import { describe, expect, it } from 'vitest'
import { InMemoryVersionedObjectStore, ObjectStoreConflictError, workspaceObjectKey } from '../src/index.ts'

const bytes = (text: string) => new TextEncoder().encode(text)

 describe('versioned OSS workspace seam', () => {
  it('creates and reads an object with a stable content version', async () => {
    const store = new InMemoryVersionedObjectStore()
    const key = workspaceObjectKey('tenant-a/workspace-1', 'src/main.ts')
    const created = await store.put(key, bytes('A'), { expectedVersion: null })
    const read = await store.get(key)
    expect(read?.body).toEqual(bytes('A'))
    expect(read?.version).toBe(created.version)
  })

  it('rejects a stale replacement and preserves the newer write', async () => {
    const store = new InMemoryVersionedObjectStore()
    const key = workspaceObjectKey('tenant-a/workspace-1', 'file.txt')
    const first = await store.put(key, bytes('A'), { expectedVersion: null })
    await store.put(key, bytes('B'), { expectedVersion: first.version })
    await expect(store.put(key, bytes('C'), { expectedVersion: first.version }))
      .rejects.toBeInstanceOf(ObjectStoreConflictError)
    expect(new TextDecoder().decode((await store.get(key))!.body)).toBe('B')
  })

  it('allows only one concurrent conditional replacement', async () => {
    const store = new InMemoryVersionedObjectStore()
    const key = workspaceObjectKey('tenant-a/workspace-1', 'file.txt')
    const first = await store.put(key, bytes('A'), { expectedVersion: null })
    const results = await Promise.allSettled([
      store.put(key, bytes('B'), { expectedVersion: first.version }),
      store.put(key, bytes('C'), { expectedVersion: first.version }),
    ])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
  })

  it('rejects workspace path traversal before an object key is built', () => {
    expect(() => workspaceObjectKey('tenant-a/workspace-1', '../outside.txt')).toThrow('escapes')
  })
})
