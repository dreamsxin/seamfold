import { createHash } from 'node:crypto'
import { joinWorkspacePath } from './path.ts'

export type ObjectVersion = string

export interface VersionedObject {
  readonly key: string
  readonly body: Uint8Array
  readonly version: ObjectVersion
  readonly updatedAt: number
}

export interface PutObjectOptions {
  /** undefined = unconditional; null = create only when absent; string = replace exact version. */
  readonly expectedVersion?: ObjectVersion | null
}

export interface VersionedObjectStore {
  get(key: string): Promise<VersionedObject | undefined>
  put(key: string, body: Uint8Array, options?: PutObjectOptions): Promise<VersionedObject>
  delete(key: string, options?: PutObjectOptions): Promise<void>
  list(prefix: string): Promise<readonly VersionedObject[]>
}

export class ObjectStoreConflictError extends Error {
  readonly code = 'FS_STALE_VERSION'
  constructor(message = 'object version does not match the write guard') {
    super(message)
  }
}

export class ObjectStoreNotFoundError extends Error {
  readonly code = 'FS_NOT_FOUND'
  constructor(key: string) {
    super(`object not found: ${key}`)
  }
}

/**
 * Deterministic reference store for contract tests and local development.
 * Production adapters must preserve the same conditional-write semantics with
 * the OSS provider's native compare-and-swap/version mechanism.
 */
export class InMemoryVersionedObjectStore implements VersionedObjectStore {
  private readonly objects = new Map<string, VersionedObject>()

  async get(key: string): Promise<VersionedObject | undefined> {
    const value = this.objects.get(key)
    return value === undefined ? undefined : cloneObject(value)
  }

  async put(key: string, body: Uint8Array, options: PutObjectOptions = {}): Promise<VersionedObject> {
    const current = this.objects.get(key)
    assertExpectedVersion(current, options.expectedVersion)
    const next: VersionedObject = {
      key,
      body: new Uint8Array(body),
      version: versionOf(body),
      updatedAt: Date.now(),
    }
    this.objects.set(key, next)
    return cloneObject(next)
  }

  async delete(key: string, options: PutObjectOptions = {}): Promise<void> {
    const current = this.objects.get(key)
    if (current === undefined) {
      if (options.expectedVersion !== undefined && options.expectedVersion !== null) {
        throw new ObjectStoreConflictError(`cannot delete absent object: ${key}`)
      }
      return
    }
    assertExpectedVersion(current, options.expectedVersion)
    this.objects.delete(key)
  }

  async list(prefix: string): Promise<readonly VersionedObject[]> {
    return [...this.objects.values()]
      .filter(object => object.key.startsWith(prefix))
      .sort((left, right) => left.key.localeCompare(right.key))
      .map(cloneObject)
  }
}

export function workspaceObjectKey(workspacePrefix: string, relativePath: string): string {
  return joinWorkspacePath(workspacePrefix, relativePath)
}

function assertExpectedVersion(current: VersionedObject | undefined, expected: ObjectVersion | null | undefined): void {
  if (expected === undefined) return
  if (expected === null) {
    if (current !== undefined) throw new ObjectStoreConflictError('object already exists')
    return
  }
  if (current?.version !== expected) throw new ObjectStoreConflictError()
}

function versionOf(body: Uint8Array): ObjectVersion {
  return createHash('sha256').update(body).digest('hex')
}

function cloneObject(object: VersionedObject): VersionedObject {
  return { ...object, body: new Uint8Array(object.body) }
}
