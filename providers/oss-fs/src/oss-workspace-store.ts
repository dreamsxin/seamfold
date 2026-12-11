import { createHash, randomUUID } from 'node:crypto'
import type { VersionedObject, VersionedObjectStore, PutObjectOptions } from './object-store.ts'
import { ObjectStoreConflictError } from './object-store.ts'
import { normalizeWorkspacePath } from './path.ts'
import { AppendPositionConflict, type WorkspaceObjects } from './workspace-objects.ts'
import { assertProjectionSize, type ProjectionChange, type ProjectionRevision, type WorkspaceProjection } from './workspace-projection.ts'

export type { ProjectionChange, ProjectionRevision, WorkspaceProjection } from './workspace-projection.ts'

interface ContentRef {
  id: string
  digest: string
  bytes: number
}

interface Change {
  path: string
  expected: string | null
  content: ContentRef | null
}

interface RecordData {
  format: 2 | 3
  workspace: string
  position: number
  previous: string | null
  id: string
  at: number
  generation: number
  phase: 'reserve' | 'publish' | 'cancel' | 'claim-execution' | 'release-execution'
  changes: Change[]
}

interface StoredFile {
  version: string
  at: number
  content: ContentRef
}

interface Snapshot {
  position: number
  digest: string | null
  generation: number
  files: Map<string, StoredFile>
  records: Map<number, string>
  reservation?: { id: string; position: number }
  executionId?: string
}

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const maxJournalBytes = 4 * 1024 * 1024
const maxContentBytes = 8 * 1024 * 1024
const idPattern = /^[0-9a-f-]{36}$/
const digestPattern = /^[0-9a-f]{64}$/

export class WorkspaceCommitUnknown extends Error {
  readonly operationId: string
  readonly position: number

  constructor(operationId: string, position: number, cause?: unknown) {
    super('OSS commit outcome is unknown', { cause })
    this.operationId = operationId
    this.position = position
  }
}

/** Append-only P0 storage candidate. One instance serves one trusted workspace. */
export class OssWorkspaceStore implements VersionedObjectStore {
  private readonly journal: string
  private readonly contents: string
  private pending: RecordData | undefined
  private readonly objects: WorkspaceObjects
  private readonly workspace: string
  private queue: Promise<unknown> = Promise.resolve()

  constructor(objects: WorkspaceObjects, workspace: string) {
    if (!workspace || normalizeWorkspacePath(workspace) !== workspace || workspace.includes('\\')) {
      throw new Error('a canonical, non-empty OSS workspace prefix is required')
    }
    this.objects = objects
    this.workspace = workspace
    this.journal = `${workspace}/commits.jsonl`
    this.contents = `${workspace}/content/`
  }

  async get(key: string): Promise<VersionedObject | undefined> {
    const path = this.relative(key)
    const file = (await this.snapshot()).files.get(path)
    return file && this.readFile(key, file)
  }

  async list(prefix: string): Promise<readonly VersionedObject[]> {
    if (!prefix.startsWith(`${this.workspace}/`)) throw new Error('list prefix is outside the workspace')
    const snapshot = await this.snapshot()
    const result: VersionedObject[] = []
    for (const path of [...snapshot.files.keys()].sort()) {
      const key = `${this.workspace}/${path}`
      if (key.startsWith(prefix)) result.push(await this.readFile(key, snapshot.files.get(path)!))
    }
    return result
  }

  put(key: string, body: Uint8Array, options: PutObjectOptions = {}): Promise<VersionedObject> {
    const path = this.relative(key)
    const bytes = new Uint8Array(body)
    return this.serialize(async () => {
      const state = await this.writableSnapshot()
      const expected = this.guard(state, path, options.expectedVersion)
      const content = await this.stage(bytes)
      const record = await this.commit(state, state.generation, [{ path, expected, content }])
      return { key, body: bytes, version: record.id, updatedAt: record.at }
    })
  }

  delete(key: string, options: PutObjectOptions = {}): Promise<void> {
    const path = this.relative(key)
    return this.serialize(async () => {
      const state = await this.writableSnapshot()
      const expected = this.guard(state, path, options.expectedVersion)
      if (expected !== null) await this.commit(state, state.generation, [{ path, expected, content: null }])
    })
  }

  /** The execution supervisor must confirm old-process quiescence before calling this. */
  advanceGeneration(expected: number): Promise<number> {
    return this.serialize(async () => {
      const state = await this.writableSnapshot()
      if (state.generation !== expected) throw new ObjectStoreConflictError('execution generation changed')
      if (state.executionId !== undefined) throw new ObjectStoreConflictError('workspace still has an active execution')
      return (await this.commit(state, expected + 1, [])).generation
    })
  }

  /** Claim a workspace before the execution driver may allocate or start anything. */
  claimExecution(generation: number, executionId: string): Promise<void> {
    return this.serialize(async () => {
      const state = await this.writableSnapshot()
      this.assertExecution(state, generation, undefined)
      await this.appendTransition(state, executionId, 'claim-execution')
    })
  }

  /** Release a claim after the supervisor verifies cleanup and publication. */
  releaseExecution(generation: number, executionId: string): Promise<void> {
    return this.serialize(async () => {
      const state = await this.writableSnapshot()
      this.assertExecution(state, generation, executionId)
      await this.appendTransition(state, executionId, 'release-execution')
    })
  }

  /** Observe an outstanding claim from a fresh supervisor for controlled recovery. */
  async activeExecution(): Promise<{ generation: number; executionId: string } | undefined> {
    const { generation, executionId } = await this.snapshot()
    if (executionId !== undefined) return { generation, executionId }
  }

  /** Requires a supervisor to establish quiescence before abandoning the operation. */
  abandonReservation(operationId: string, executionId?: string): Promise<void> {
    return this.serialize(async () => {
      const state = await this.snapshot()
      if (state.reservation?.id !== operationId || state.executionId !== executionId) {
        throw new ObjectStoreConflictError('reservation or execution ownership changed')
      }
      await this.appendTransition(state, operationId, 'cancel')
    })
  }

  /** Build a complete projection from one confirmed journal revision. */
  readProjection(generation: number, executionId?: string): Promise<WorkspaceProjection> {
    return this.serialize(async () => {
      const state = await this.writableSnapshot()
      this.assertExecution(state, generation, executionId)
      if (state.digest === null) throw new Error('missing execution generation record')
      let totalBytes = 0
      for (const file of state.files.values()) totalBytes += file.content.bytes
      assertProjectionSize(state.files.size, totalBytes)
      const files: VersionedObject[] = []
      for (const path of [...state.files.keys()].sort()) {
        files.push(await this.readFile(`${this.workspace}/${path}`, state.files.get(path)!))
      }
      return { revision: { workspace: this.workspace, generation, position: state.position, digest: state.digest }, files }
    })
  }

  /** Recheck the prepared projection before the supervisor permits a launch. */
  assertProjectionCurrent(revision: ProjectionRevision, executionId?: string): Promise<void> {
    const expected = { ...revision }
    return this.serialize(async () => {
      const state = await this.writableSnapshot()
      this.assertExecution(state, expected.generation, executionId)
      if (expected.workspace !== this.workspace || state.position !== expected.position || state.digest !== expected.digest) {
        throw new ObjectStoreConflictError('execution projection revision changed')
      }
    })
  }

  publishProjection(generation: number, effects: readonly ProjectionChange[], executionId?: string): Promise<void> {
    const changes = effects.map(effect => ({ ...effect, body: effect.body === null ? null : new Uint8Array(effect.body) }))
    return this.serialize(async () => {
      const state = await this.writableSnapshot()
      this.assertExecution(state, generation, executionId)
      const paths = new Set<string>()
      for (const change of changes) {
        this.checkPath(change.path)
        if (paths.has(change.path)) throw new Error('duplicate projection path')
        paths.add(change.path)
        this.guard(state, change.path, change.expected)
      }
      const prepared: Change[] = []
      for (const { path, expected, body } of changes) {
        prepared.push({ path, expected, content: body === null ? null : await this.stage(body) })
      }
      if (prepared.length) await this.commit(state, generation, prepared)
    })
  }

  private assertExecution(state: Snapshot, generation: number, executionId: string | undefined): void {
    if (generation < 1 || state.generation !== generation) throw new ObjectStoreConflictError('execution generation changed')
    if (state.executionId !== executionId) throw new ObjectStoreConflictError('workspace execution ownership changed')
  }

  private async appendTransition(state: Snapshot, id: string, phase: 'cancel' | 'claim-execution' | 'release-execution'): Promise<void> {
    const record: RecordData = {
      format: phase === 'cancel' ? 2 : 3, workspace: this.workspace,
      position: state.position, previous: state.digest, id, at: Date.now(), phase,
      generation: state.generation, changes: [],
    }
    const { body, digest } = serializeRecord(record)
    const owner = phase === 'release-execution' ? undefined : phase === 'claim-execution' ? id : state.executionId
    this.assertJournalCapacity(record.position + body.byteLength, state.generation, owner)
    this.apply(state, record, digest, body.byteLength)
    await this.appendRecord(record, digest, body)
  }

  private assertJournalCapacity(endPosition: number, generation: number, executionId: string | undefined): void {
    // Hold room for a bounded release record even when file tools fill the
    // workspace journal during an execution.
    if (executionId !== undefined) {
      const release = serializeRecord({
        format: 3, workspace: this.workspace, position: maxJournalBytes, previous: '0'.repeat(64),
        id: executionId, at: Number.MAX_SAFE_INTEGER, phase: 'release-execution', generation, changes: [],
      })
      endPosition += release.body.byteLength
    }
    if (endPosition > maxJournalBytes) throw new Error('P0 workspace journal exceeds the size limit')
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action)
    this.queue = result.catch(() => undefined)
    return result
  }

  private async writableSnapshot(): Promise<Snapshot> {
    const state = await this.snapshot()
    if (this.pending) {
      const record = this.pending
      if (!state.records.has(record.position)) throw new WorkspaceCommitUnknown(record.id, record.position)
      this.pending = undefined
    }
    if (state.reservation) throw new WorkspaceCommitUnknown(state.reservation.id, state.reservation.position)
    return state
  }

  private relative(key: string): string {
    const prefix = `${this.workspace}/`
    if (!key.startsWith(prefix)) throw new Error('object key is outside the workspace')
    const path = key.slice(prefix.length)
    this.checkPath(path)
    return path
  }

  private checkPath(path: string): void {
    if (!path || path.includes('\\') || normalizeWorkspacePath(path) !== path) throw new Error('invalid workspace file path')
  }

  private async readFile(key: string, file: StoredFile): Promise<VersionedObject> {
    const body = await this.objects.read(`${this.contents}${file.content.id}`, file.content.bytes)
    if (!body || body.byteLength !== file.content.bytes || sha256(body) !== file.content.digest) {
      throw new Error('missing or corrupted OSS workspace content')
    }
    return { key, body, version: file.version, updatedAt: file.at }
  }

  private async stage(body: Uint8Array): Promise<ContentRef> {
    if (body.byteLength > maxContentBytes) throw new Error('P0 workspace file exceeds the size limit')
    const id = randomUUID()
    await this.objects.create(`${this.contents}${id}`, body)
    return { id, digest: sha256(body), bytes: body.byteLength }
  }

  private guard(state: Snapshot, path: string, expected: string | null | undefined): string | null {
    const actual = state.files.get(path)?.version ?? null
    if (expected !== undefined && expected !== actual) throw new ObjectStoreConflictError()
    return actual
  }

  private async commit(state: Snapshot, generation: number, changes: Change[]): Promise<RecordData> {
    const now = Date.now()
    const id = randomUUID()
    const reservation: RecordData = {
      format: 2, workspace: this.workspace, position: state.position, previous: state.digest,
      id, at: now, phase: 'reserve', generation: state.generation, changes: [],
    }
    const reserved = serializeRecord(reservation)
    const publication: RecordData = {
      ...reservation, phase: 'publish', position: state.position + reserved.body.byteLength,
      previous: reserved.digest, generation, changes,
    }
    const published = serializeRecord(publication)
    this.assertJournalCapacity(publication.position + published.body.byteLength, state.generation, state.executionId)
    // Validate both transitions before persisting a reservation so malformed
    // effects cannot strand a pending operation in the journal.
    this.apply(state, reservation, reserved.digest, reserved.body.byteLength)
    this.apply(state, publication, published.digest, published.body.byteLength)
    await this.appendRecord(reservation, reserved.digest, reserved.body)
    await this.appendRecord(publication, published.digest, published.body)
    return publication
  }

  private async appendRecord(record: RecordData, digest: string, body: Uint8Array): Promise<void> {
    this.pending = record
    let appendError: unknown
    try {
      await this.objects.append(this.journal, record.position, body)
    } catch (error) {
      if (error instanceof AppendPositionConflict) {
        this.pending = undefined
        throw new ObjectStoreConflictError('OSS commit position changed')
      }
      appendError = error
    }
    const observed = await this.snapshot().catch(() => undefined)
    const occupied = observed?.records.get(record.position)
    if (occupied === undefined) throw new WorkspaceCommitUnknown(record.id, record.position, appendError)
    this.pending = undefined
    if (occupied !== digest) throw new ObjectStoreConflictError('another OSS commit occupies this position')
  }

  private async snapshot(): Promise<Snapshot> {
    const state: Snapshot = { position: 0, digest: null, generation: 0, files: new Map(), records: new Map() }
    const bytes = await this.objects.read(this.journal, maxJournalBytes)
    if (bytes === undefined) return state
    const text = decoder.decode(bytes)
    if (!text.endsWith('\n') || encoder.encode(text).byteLength !== bytes.byteLength) throw new Error('incomplete OSS journal')
    for (const line of text.slice(0, -1).split('\n')) {
      const { record, digest } = JSON.parse(line) as { record: RecordData; digest: string }
      if (sha256(encoder.encode(JSON.stringify(record))) !== digest) throw new Error('OSS journal checksum mismatch')
      this.apply(state, record, digest, encoder.encode(line).byteLength + 1)
    }
    return state
  }

  private apply(state: Snapshot, record: RecordData, digest: string, bytes: number): void {
    const { format, workspace, position, previous, id, at, phase, generation, changes } = record
    const executionTransition = phase === 'claim-execution' || phase === 'release-execution'
    if (format !== (executionTransition ? 3 : 2) || workspace !== this.workspace || position !== state.position || previous !== state.digest
      || typeof id !== 'string' || !idPattern.test(id) || !Number.isSafeInteger(at)
      || !Array.isArray(changes) || !Number.isSafeInteger(generation)) {
      throw new Error('invalid OSS journal record')
    }
    if (executionTransition) {
      if (state.reservation || changes.length || generation !== state.generation || generation < 1) {
        throw new Error('invalid OSS execution transition')
      }
      if (phase === 'claim-execution' && state.executionId === undefined) {
        state.executionId = id
      } else if (phase === 'release-execution' && state.executionId === id) {
        delete state.executionId
      } else {
        throw new Error('invalid OSS execution ownership')
      }
    } else if (phase === 'reserve') {
      if (state.reservation || changes.length || generation !== state.generation) throw new Error('invalid OSS reservation')
      state.reservation = { id, position: position + bytes }
    } else if (phase === 'publish') {
      const expectedGeneration = changes.length ? state.generation : state.generation + 1
      if (state.reservation?.id !== id || generation !== expectedGeneration || (!changes.length && state.executionId !== undefined)) {
        throw new Error('invalid OSS publication')
      }
      this.applyChanges(state, record)
      delete state.reservation
    } else if (phase === 'cancel') {
      if (state.reservation?.id !== id || changes.length || generation !== state.generation) {
        throw new Error('invalid OSS cancellation')
      }
      delete state.reservation
    } else {
      throw new Error('unknown OSS journal phase')
    }
    state.records.set(position, digest)
    state.position += bytes
    state.digest = digest
    state.generation = generation
  }

  private applyChanges(state: Snapshot, { id, at, changes }: RecordData): void {
    const paths = new Set<string>()
    for (const { path, expected, content } of changes) {
      this.checkPath(path)
      if (paths.has(path) || (state.files.get(path)?.version ?? null) !== expected) throw new Error('invalid OSS mutation')
      paths.add(path)
      if (content === null) {
        state.files.delete(path)
      } else {
        if (typeof content.id !== 'string' || !idPattern.test(content.id)
          || typeof content.digest !== 'string' || !digestPattern.test(content.digest)
          || !Number.isSafeInteger(content.bytes) || content.bytes < 0 || content.bytes > maxContentBytes) {
          throw new Error('invalid OSS content reference')
        }
        state.files.set(path, { version: id, at, content })
      }
    }
    for (const path of state.files.keys()) {
      let separator = path.lastIndexOf('/')
      while (separator >= 0) {
        if (state.files.has(path.slice(0, separator))) throw new Error('file conflicts with a workspace directory')
        separator = path.lastIndexOf('/', separator - 1)
      }
    }
  }
}

function serializeRecord(record: RecordData): { body: Uint8Array; digest: string } {
  const digest = sha256(encoder.encode(JSON.stringify(record)))
  return { body: encoder.encode(`${JSON.stringify({ record, digest })}\n`), digest }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
