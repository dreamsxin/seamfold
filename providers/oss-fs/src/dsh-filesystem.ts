import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { applyHunks, type PatchHunk } from '@deepseek-ai/dsh-fs-patch'
import { FileSystem, FsError, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type {
  FsDeleteOutcome, FsDirEntry, FsEditOutcome, FsEditRequest, FsInfo, FsMoveOutcome,
  FsPathInfo, FsTarget, FsWriteBytesOutcome, FsWriteIntent, FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { ObjectStoreConflictError } from './object-store.ts'
import type { ObjectVersion, VersionedObjectStore } from './object-store.ts'
import { joinWorkspacePath, normalizeWorkspacePath, WorkspacePathError } from './path.ts'

export interface DshOssFileSystemConfig {
  /** Bucket/key prefix bound by trusted deployment configuration to one workspace. */
  workspacePrefix: string
  /** Absolute path actually mounted in the paired subprocess execution world. */
  executionRoot: string
  /** Bound returned edit/write context; larger files still work but return no basis. */
  diffBasisMaxBytes?: number
  /** DSH mutation default advertised to tools; enforcement remains per-call. */
  defaultSandboxMode?: Exclude<SandboxMode, 'danger-full-access'>
}

/** The supervisor owns this binding and invalidates it on projection loss. */
export interface WorkspaceExecutionBinding {
  pathFor(workspacePrefix: string, relativePath: string): string | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    objectStore: VersionedObjectStore
    workspaceExecution: WorkspaceExecutionBinding
  }
}

const DEFAULT_DIFF_BASIS_MAX_BYTES = 10 * 1024 * 1024
const MAX_READ_BYTES = 64 * 1024 * 1024
const UTF8 = new TextDecoder('utf-8', { fatal: true })

/**
 * DSH FileSystem adapter for a workspace-scoped, versioned object store.
 * `executionRoot` must be the real shared mount path used by ctx.subprocess;
 * setting a string does not mount storage or prove the execution-world seam.
 */
export class DshOssFileSystem extends FileSystem {
  static inject = ['objectStore', 'workspaceExecution']
  static Config = z.object({
    workspacePrefix: z.string(),
    executionRoot: z.string(),
    diffBasisMaxBytes: z.number().default(DEFAULT_DIFF_BASIS_MAX_BYTES),
    defaultSandboxMode: z.union(['read-only', 'workspace-write'] as const).default('read-only'),
  })

  readonly config: DshOssFileSystemConfig
  readonly objectStore: VersionedObjectStore
  private readonly diffBasisMaxBytes: number
  private readonly prefix: string
  private readonly executionRoot: string

  constructor(ctx: Context, config: DshOssFileSystemConfig) {
    super(ctx)
    if (!config.workspacePrefix || !config.executionRoot || !posix.isAbsolute(config.executionRoot)) {
      throw new Error('dsh-fs-oss requires a workspacePrefix and an absolute, deployment-provided executionRoot')
    }
    const basisLimit = config.diffBasisMaxBytes ?? DEFAULT_DIFF_BASIS_MAX_BYTES
    if (!Number.isSafeInteger(basisLimit) || basisLimit <= 0 || basisLimit > MAX_READ_BYTES) {
      throw new Error(`diffBasisMaxBytes must be between 1 and ${MAX_READ_BYTES}`)
    }
    this.config = config
    this.diffBasisMaxBytes = basisLimit
    this.prefix = normalizeWorkspacePath(config.workspacePrefix)
    if (this.prefix !== config.workspacePrefix || this.prefix.includes(':')) {
      throw new Error('dsh-fs-oss requires a canonical workspace prefix without colons')
    }
    this.executionRoot = posix.resolve(config.executionRoot)
    this.objectStore = ctx.objectStore
    if (!this.objectStore || !ctx.workspaceExecution || !this.prefix || this.executionRoot === '/') {
      throw new Error('dsh-fs-oss requires a non-root workspace and trusted execution binding')
    }
  }

  override get sandboxMode(): SandboxMode | undefined {
    return this.config.defaultSandboxMode ?? 'read-only'
  }

  override async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    checkAbort(opts?.signal)
    try {
      const cwd = opts?.cwd === undefined ? '' : this.relativePath(opts.cwd)
      const input = path.startsWith('/') ? this.relativePath(path) : `${cwd}/${path}`
      if (path.includes('\\')) throw new WorkspacePathError('backslash is outside the supported workspace path syntax')
      return this.targetForRelative(normalizeWorkspacePath(input))
    } catch (error) {
      if (error instanceof WorkspacePathError) throw new FsError(error.message, 'FS_PERMISSION_DENIED', { cause: error })
      throw error
    }
  }

  override processPath(target: FsTarget): string {
    return this.executionPath(target)
  }

  override fileUrl(target: FsTarget): string {
    return pathToFileURL(this.executionPath(target), { windows: false }).href
  }

  override contains(parent: FsTarget, child: FsTarget): boolean {
    const relative = posix.relative(`/${this.targetPath(parent)}`, `/${this.targetPath(child)}`)
    return relative === '' || (relative !== '..' && !relative.startsWith('../') && !posix.isAbsolute(relative))
  }

  override async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    checkAbort(signal)
    const key = this.objectKey(target)
    if (this.targetPath(target) === '') return { type: 'directory', version: FsVersion('root') }
    const file = await this.objectStore.get(key)
    if (file) return { type: 'file', size: file.body.byteLength, version: FsVersion(file.version) }
    const children = await this.objectStore.list(`${key}/`)
    if (children.length === 0) return undefined
    return { type: 'directory', version: FsVersion(directoryVersion(children)) }
  }

  override async lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    const target = await this.resolve(path, { ...opts, ...(signal === undefined ? {} : { signal }) })
    const info = await this.stat(target, signal)
    return info
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    const object = await this.readObject(target, signal)
    try {
      if (object.body.subarray(0, 8192).includes(0)) throw new Error('binary content')
      return UTF8.decode(object.body)
    } catch (cause) {
      throw new FsError(`cannot read "${target.displayPath}": invalid UTF-8`, 'FS_NOT_TEXT', { cause })
    }
  }

  override async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    const text = await this.readText(target, signal)
    return (async function* () { checkAbort(signal); yield text })()
  }

  override async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    const object = await this.readObject(target, signal)
    if (object.body.byteLength > maxBytes) throw new FsError(`cannot read "${target.displayPath}": too large`, 'FS_TOO_LARGE')
    return new Uint8Array(object.body)
  }

  override async readByteRange(target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array> {
    checkAbort(signal)
    if (!Number.isSafeInteger(range.offset) || !Number.isSafeInteger(range.length) || range.offset < 0 || range.length < 0) {
      throw new FsError('byte range must contain non-negative safe integers', 'FS_IO_ERROR')
    }
    const object = await this.readObject(target, signal)
    return object.body.slice(range.offset, Math.min(object.body.length, range.offset + range.length))
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    checkAbort(signal)
    const key = this.objectKey(target)
    if ((await this.stat(target, signal))?.type !== 'directory') throw new FsError('not a workspace directory', 'FS_NOT_DIRECTORY')
    const base = `${key}/`
    const listed = await this.objectStore.list(base)
    const children = new Map<string, { type: 'file' | 'directory'; version?: ObjectVersion; size?: number }>()
    for (const object of listed) {
      const rest = object.key.slice(base.length)
      if (!rest) continue
      const slash = rest.indexOf('/')
      const name = slash < 0 ? rest : rest.slice(0, slash)
      if (!name) continue
      if (slash >= 0) {
        children.set(name, { type: 'directory' })
      } else if (!children.has(name)) {
        children.set(name, { type: 'file', version: object.version, size: object.body.byteLength })
      }
    }
    return [...children.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, info]) => {
      const child = this.targetForRelative(this.relativeKey(target, name))
      return { name, type: info.type, target: child, ...info.version ? { version: FsVersion(info.version) } : {}, ...info.size !== undefined ? { size: info.size } : {} }
    })
  }

  override async writeText(target: FsTarget, content: string, expected?: FsWriteIntent, signal?: AbortSignal, policy?: SandboxExecutionPolicy): Promise<FsWriteOutcome> {
    this.assertWritable(target, policy)
    checkAbort(signal)
    const key = this.objectKey(target)
    const current = await this.objectStore.get(key)
    const guard = this.guardForWrite(current?.version, expected)
    const bytes = new TextEncoder().encode(content)
    checkAbort(signal)
    this.assertWritable(target, policy)
    try {
      const saved = await this.objectStore.put(key, bytes, { expectedVersion: guard })
      return { operation: current ? 'update' : 'create', version: FsVersion(saved.version), before: basis(current?.body, this.diffBasisMaxBytes), after: content }
    } catch (cause) { throw mapStoreError(cause, expected, target.displayPath) }
  }

  override async writeBytes(target: FsTarget, data: Uint8Array, expected?: FsWriteIntent, signal?: AbortSignal, policy?: SandboxExecutionPolicy): Promise<FsWriteBytesOutcome> {
    this.assertWritable(target, policy)
    checkAbort(signal)
    const key = this.objectKey(target)
    const current = await this.objectStore.get(key)
    const guard = this.guardForWrite(current?.version, expected)
    checkAbort(signal)
    this.assertWritable(target, policy)
    try {
      const saved = await this.objectStore.put(key, new Uint8Array(data), { expectedVersion: guard })
      return { operation: current ? 'update' : 'create', version: FsVersion(saved.version) }
    } catch (cause) { throw mapStoreError(cause, expected, target.displayPath) }
  }

  override async editText(target: FsTarget, edit: FsEditRequest, expected?: { version: FsVersion }, signal?: AbortSignal, policy?: SandboxExecutionPolicy): Promise<FsEditOutcome> {
    this.assertWritable(target, policy)
    checkAbort(signal)
    const current = await this.readObject(target, signal)
    if (expected && current.version !== expected.version) throw stale(target.displayPath)
    let before: string
    try { before = normalizeText(UTF8.decode(current.body)) } catch (cause) { throw new FsError(`cannot edit "${target.displayPath}": invalid UTF-8`, 'FS_NOT_TEXT', { cause }) }
    const oldString = normalizeText(edit.oldString)
    const newString = normalizeText(edit.newString)
    const matches = countMatches(before, oldString)
    if (!edit.oldString || matches === 0) throw new FsError(`cannot edit "${target.displayPath}": match not found`, 'FS_EDIT_NOT_FOUND')
    if (!edit.replaceAll && matches !== 1) throw new FsError(`cannot edit "${target.displayPath}": match is ambiguous`, 'FS_AMBIGUOUS_EDIT')
    const after = edit.replaceAll ? before.split(oldString).join(newString) : before.replace(oldString, () => newString)
    checkAbort(signal)
    try {
      const saved = await this.objectStore.put(this.objectKey(target), new TextEncoder().encode(after), { expectedVersion: current.version })
      return { before, after, version: FsVersion(saved.version) }
    } catch (cause) { throw mapStoreError(cause, expected && { kind: 'replaceIfVersion', version: expected.version }, target.displayPath) }
  }

  override async patchText(target: FsTarget, hunks: readonly PatchHunk[], expected?: { version: FsVersion }, signal?: AbortSignal, policy?: SandboxExecutionPolicy): Promise<FsEditOutcome> {
    this.assertWritable(target, policy)
    checkAbort(signal)
    const current = await this.readObject(target, signal)
    if (expected && current.version !== expected.version) throw stale(target.displayPath)
    let before: string
    try { before = UTF8.decode(current.body).replace(/\r\n|\r/g, '\n') } catch (cause) { throw new FsError(`cannot patch "${target.displayPath}": invalid UTF-8`, 'FS_NOT_TEXT', { cause }) }
    const applied = applyHunks(before, hunks)
    if (!applied.ok) throw new FsError(`cannot patch "${target.displayPath}": hunk did not match`, 'FS_PATCH_MISMATCH')
    checkAbort(signal)
    try {
      const saved = await this.objectStore.put(this.objectKey(target), new TextEncoder().encode(applied.after), { expectedVersion: current.version })
      return { before, after: applied.after, version: FsVersion(saved.version) }
    } catch (cause) { throw mapStoreError(cause, expected && { kind: 'replaceIfVersion', version: expected.version }, target.displayPath) }
  }

  override async deleteFile(target: FsTarget, expected?: { version: FsVersion }, signal?: AbortSignal, policy?: SandboxExecutionPolicy): Promise<FsDeleteOutcome> {
    this.assertWritable(target, policy)
    checkAbort(signal)
    const current = await this.objectStore.get(this.objectKey(target))
    if (!current) {
      if (expected) throw stale(target.displayPath)
      return { before: null }
    }
    if (expected && current.version !== expected.version) throw stale(target.displayPath)
    checkAbort(signal)
    this.assertWritable(target, policy)
    try {
      await this.objectStore.delete(current.key, { expectedVersion: current.version })
      return { before: basis(current.body, this.diffBasisMaxBytes) }
    } catch (cause) { throw mapStoreError(cause, expected && { kind: 'replaceIfVersion', version: expected.version }, target.displayPath) }
  }

  override async moveFile(source: FsTarget, destination: FsTarget, options: { hunks?: readonly PatchHunk[]; expectedSource?: { version: FsVersion }; expectedDestination?: FsWriteIntent }, signal?: AbortSignal, policy?: SandboxExecutionPolicy): Promise<FsMoveOutcome> {
    if (this.targetPath(source) === this.targetPath(destination)) throw new FsError('source and destination are identical', 'FS_SAME_TARGET')
    this.assertWritable(source, policy)
    this.assertWritable(destination, policy)
    checkAbort(signal)
    const sourceObject = await this.readObject(source, signal)
    if (options.expectedSource && sourceObject.version !== options.expectedSource.version) throw stale(source.displayPath)
    const destinationCurrent = await this.objectStore.get(this.objectKey(destination))
    const destinationGuard = this.guardForWrite(destinationCurrent?.version, options.expectedDestination)
    const sourceBefore = basis(sourceObject.body, this.diffBasisMaxBytes)
    let destinationBytes = sourceObject.body
    if (options.hunks) {
      let text: string
      try { text = UTF8.decode(sourceObject.body).replace(/\r\n|\r/g, '\n') } catch (cause) { throw new FsError('move patch source is not UTF-8 text', 'FS_NOT_TEXT', { cause }) }
      const applied = applyHunks(text, options.hunks)
      if (!applied.ok) throw new FsError('move patch did not match', 'FS_PATCH_MISMATCH')
      destinationBytes = new TextEncoder().encode(applied.after)
    }
    checkAbort(signal)
    this.assertWritable(source, policy)
    this.assertWritable(destination, policy)
    let outcome: FsWriteOutcome
    try {
      const published = await this.objectStore.put(this.objectKey(destination), destinationBytes, { expectedVersion: destinationGuard })
      outcome = { operation: destinationCurrent ? 'update' : 'create', version: FsVersion(published.version), before: basis(destinationCurrent?.body, this.diffBasisMaxBytes), after: safeText(destinationBytes) }
    } catch (cause) { throw mapStoreError(cause, options.expectedDestination, destination.displayPath) }
    try {
      this.assertWritable(source, policy)
      await this.objectStore.delete(sourceObject.key, { expectedVersion: sourceObject.version })
      return { sourceBefore, destination: outcome, sourceDeleted: true }
    } catch (error) {
      const failure = toFsFailure(error)
      return { sourceBefore, destination: outcome, sourceDeleted: false, sourceFailure: { code: failure.code, message: failure.message } }
    }
  }

  private targetForRelative(relative: string): FsTarget {
    return { targetKey: FsTargetKey(`${this.prefix}:${relative}`), displayPath: posix.join(this.executionRoot, relative) }
  }

  private relativePath(input: string): string {
    if (input.includes('\\')) throw new WorkspacePathError('invalid workspace path separator')
    if (!input.startsWith('/')) return normalizeWorkspacePath(input)
    if (input === this.executionRoot) return ''
    if (!input.startsWith(`${this.executionRoot}/`)) throw new WorkspacePathError('path is outside this execution root')
    return normalizeWorkspacePath(input.slice(this.executionRoot.length + 1))
  }

  private targetPath(target: FsTarget): string {
    const prefix = `${this.prefix}:`
    const relative = target.targetKey.slice(prefix.length)
    if (!target.targetKey.startsWith(prefix) || relative.includes('\\') || relative.split('/').some(part => part === '..')
      || normalizeWorkspacePath(relative) !== relative) {
      throw new FsError('filesystem target is outside the bound workspace', 'FS_PERMISSION_DENIED')
    }
    return relative
  }

  private relativeKey(target: FsTarget, child: string): string {
    return posix.join(this.targetPath(target), child)
  }

  private objectKey(target: FsTarget): string {
    return joinWorkspacePath(this.prefix, this.targetPath(target))
  }

  private executionPath(target: FsTarget): string {
    const relative = this.targetPath(target)
    const expected = posix.join(this.executionRoot, relative)
    if (this.ctx.workspaceExecution.pathFor(this.prefix, relative) !== expected) {
      throw new FsError('filesystem target has no active execution mapping', 'FS_PERMISSION_DENIED')
    }
    return expected
  }

  private async readObject(target: FsTarget, signal?: AbortSignal) {
    checkAbort(signal)
    if (this.targetPath(target) === '') throw new FsError('workspace root is a directory', 'FS_NOT_REGULAR_FILE')
    const object = await this.objectStore.get(this.objectKey(target))
    checkAbort(signal)
    if (!object) throw new FsError(`file not found: ${target.displayPath}`, 'FS_NOT_FOUND')
    return object
  }

  private guardForWrite(current: ObjectVersion | undefined, expected?: FsWriteIntent): ObjectVersion | null {
    if (!expected) return current ?? null
    if (expected.kind === 'createIfAbsent') {
      if (current !== undefined) throw new FsError('target changed since it was observed absent', 'FS_NOT_OBSERVED')
      return null
    }
    if (current === undefined || current !== expected.version) throw new FsError('target version is stale', 'FS_STALE_VERSION')
    return expected.version
  }

  private assertWritable(target: FsTarget, policy?: SandboxExecutionPolicy): void {
    const path = this.executionPath(target)
    if (this.targetPath(target) === '') throw new FsError('workspace root is a directory', 'FS_NOT_REGULAR_FILE')
    const effective = policy ?? { mode: this.sandboxMode, workspaceRoot: this.executionRoot }
    if (effective.mode !== 'workspace-write') throw new FsError('sandbox policy denies filesystem mutation', 'FS_SANDBOX_DENIED')
    const roots = [effective.workspaceRoot, ...(policy?.additionalWritableRoots ?? [])].filter(root => posix.isAbsolute(root)).map(root => posix.resolve(root))
    if (!roots.some(root => {
      const relative = posix.relative(root, path)
      return relative === '' || (!relative.startsWith('../') && relative !== '..' && !posix.isAbsolute(relative))
    })) throw new FsError('sandbox policy denies filesystem mutation outside writable roots', 'FS_SANDBOX_DENIED')
  }
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new FsError('workspace operation cancelled', 'FS_ABORTED', { cause: signal.reason })
}

function stale(path: string): FsError { return new FsError(`stale filesystem version: ${path}`, 'FS_STALE_VERSION') }
function countMatches(text: string, needle: string): number { return needle === '' ? 0 : text.split(needle).length - 1 }
function safeText(bytes: Uint8Array): string { try { return UTF8.decode(bytes) } catch { return '' } }
function basis(bytes: Uint8Array | undefined, maxBytes: number): string | null {
  if (!bytes || bytes.byteLength >= maxBytes) return null
  try { return UTF8.decode(bytes).replace(/\r\n|\r/g, '\n') } catch { return null }
}
function normalizeText(text: string): string { return text.replace(/\r\n|\r/g, '\n') }
function directoryVersion(objects: readonly { key: string; version: string }[]): string {
  return createHash('sha256').update(JSON.stringify(objects.map(({ key, version }) => [key, version]))).digest('hex')
}
function toFsFailure(error: unknown): { code: import('@deepseek-ai/dsh-fs').FsErrorCode; message: string } {
  if (error instanceof FsError) return { code: error.code, message: error.message }
  if (error instanceof ObjectStoreConflictError) return { code: 'FS_STALE_VERSION', message: error.message }
  return { code: 'FS_IO_ERROR', message: error instanceof Error ? error.message : String(error) }
}
function mapStoreError(error: unknown, expected: FsWriteIntent | { kind: 'replaceIfVersion'; version: FsVersion } | undefined, path: string): FsError {
  if (error instanceof FsError) return error
  if (error instanceof ObjectStoreConflictError) {
    const code = expected?.kind === 'createIfAbsent' ? 'FS_NOT_OBSERVED' : 'FS_STALE_VERSION'
    return new FsError(`conditional mutation failed for "${path}": ${error.message}`, code, { cause: error })
  }
  return new FsError(`object store operation failed for "${path}"`, 'FS_IO_ERROR', { cause: error })
}

export default DshOssFileSystem
