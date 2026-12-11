import { Buffer } from 'node:buffer'
import type { VersionedObject } from './object-store.ts'
import { normalizeWorkspacePath } from './path.ts'

export interface ProjectionRevision {
  readonly workspace: string
  readonly generation: number
  readonly position: number
  readonly digest: string
}

export interface WorkspaceProjection {
  readonly revision: ProjectionRevision
  readonly files: readonly VersionedObject[]
}

export interface ProjectionChange {
  path: string
  expected: string | null
  body: Uint8Array | null
}

export interface ObservedProjectionFile {
  readonly path: string
  readonly body: Uint8Array
  readonly device: bigint
  readonly inode: bigint
  readonly ctimeNs: bigint
}

const maxProjectionBytes = 32 * 1024 * 1024
const maxProjectionFiles = 1024

export function assertProjectionSize(fileCount: number, bytes: number): void {
  if (fileCount > maxProjectionFiles || bytes > maxProjectionBytes) {
    throw new Error('P0 workspace projection exceeds its size limit')
  }
}

/** Derive publication effects after the supervisor verifies both captures and process cleanup. */
export function projectionChanges(
  projection: WorkspaceProjection,
  before: readonly ObservedProjectionFile[],
  after: readonly ObservedProjectionFile[],
): ProjectionChange[] {
  const previous = indexCapture(before)
  const current = indexCapture(after)
  const prefix = `${projection.revision.workspace}/`
  if (projection.files.length !== previous.size) throw new Error('projection baseline file set differs from OSS')

  const changes: ProjectionChange[] = []
  for (const file of projection.files) {
    if (!file.key.startsWith(prefix)) throw new Error('projection file is outside the bound workspace')
    const path = file.key.slice(prefix.length)
    const seeded = previous.get(path)
    if (!seeded || Buffer.compare(file.body, seeded.body) !== 0) {
      throw new Error('projection baseline differs from OSS')
    }
    previous.delete(path)
    const observed = current.get(path)
    if (!observed) {
      changes.push({ path, expected: file.version, body: null })
      continue
    }
    if (observed.device !== seeded.device || observed.ctimeNs < seeded.ctimeNs) {
      throw new Error('projection observation device or clock changed')
    }
    if (observed.inode !== seeded.inode || observed.ctimeNs !== seeded.ctimeNs || Buffer.compare(observed.body, seeded.body) !== 0) {
      changes.push({ path, expected: file.version, body: new Uint8Array(observed.body) })
    }
    current.delete(path)
  }
  for (const [path, file] of current) {
    changes.push({ path, expected: null, body: new Uint8Array(file.body) })
  }
  return changes
}

function indexCapture(files: readonly ObservedProjectionFile[]): Map<string, ObservedProjectionFile> {
  const indexed = new Map<string, ObservedProjectionFile>()
  let totalBytes = 0
  assertProjectionSize(files.length, totalBytes)
  for (const file of files) {
    const { path, device, inode, ctimeNs } = file
    if (!path || path.includes('\\') || normalizeWorkspacePath(path) !== path || indexed.has(path)) {
      throw new Error('invalid or duplicate path in projection observation')
    }
    if (typeof device !== 'bigint' || device < 0n || typeof inode !== 'bigint' || inode <= 0n
      || typeof ctimeNs !== 'bigint' || ctimeNs <= 0n) {
      throw new Error('invalid node metadata in projection observation')
    }
    totalBytes += file.body.byteLength
    assertProjectionSize(files.length, totalBytes)
    indexed.set(path, file)
  }
  return indexed
}
