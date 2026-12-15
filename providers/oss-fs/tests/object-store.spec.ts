import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { DshOssFileSystem } from '../src/dsh-filesystem.ts'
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


describe('DSH FileSystem adapter', () => {
  async function fixture() {
    const ctx = new Context() as Context & { objectStore: InMemoryVersionedObjectStore }
    const objectStore = new InMemoryVersionedObjectStore()
    await ctx.plugin(ctx => {
      ctx.provide('objectStore', objectStore)
      ctx.provide('workspaceExecution', { pathFor: (_workspace: string, path: string) => `/workspace${path ? `/${path}` : ''}` })
    })
    await ctx.plugin(DshOssFileSystem, {
      workspacePrefix: 'tenant-a/workspace-1',
      executionRoot: '/workspace',
      diffBasisMaxBytes: 1024,
      defaultSandboxMode: 'workspace-write',
    })
    return { fs: ctx.fs, objectStore }
  }

  it('maps a resolved target into the explicitly bound execution mount', async () => {
    const { fs } = await fixture()
    const target = await fs.resolve('src/main.ts')
    expect(fs.processPath(target)).toBe('/workspace/src/main.ts')
    expect(fs.fileUrl(target)).toBe('file:///workspace/src/main.ts')
  })

  it('applies DSH create/version guards and preserves the winning value', async () => {
    const { fs } = await fixture()
    const target = await fs.resolve('file.txt')
    const created = await fs.writeText(target, 'A', { kind: 'createIfAbsent' })
    await fs.writeText(target, 'B', { kind: 'replaceIfVersion', version: created.version })
    await expect(fs.writeText(target, 'C', { kind: 'replaceIfVersion', version: created.version }))
      .rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    expect(await fs.readText(target)).toBe('B')
  })

  it('passes the observation version through edit and rejects stale edits', async () => {
    const { fs } = await fixture()
    const target = await fs.resolve('edit.txt')
    const created = await fs.writeText(target, 'keep\nold\ntail\n')
    const edited = await fs.editText(target, { oldString: 'old', newString: 'new', replaceAll: false }, { version: created.version })
    expect(edited.after).toBe('keep\nnew\ntail\n')
    await expect(fs.editText(target, { oldString: 'keep', newString: 'lost', replaceAll: false }, { version: created.version }))
      .rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    expect(await fs.readText(target)).toBe('keep\nnew\ntail\n')
  })

  it('enforces the per-call sandbox write root and the bound workspace prefix', async () => {
    const { fs, objectStore } = await fixture()
    const target = await fs.resolve('file.txt')
    await expect(fs.writeText(target, 'denied', undefined, undefined, {
      mode: 'workspace-write', workspaceRoot: '/other-workspace',
    })).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    await expect(fs.resolve('../escape.txt')).rejects.toMatchObject({ code: 'FS_PERMISSION_DENIED' })
    expect(await objectStore.list('tenant-a/')).toHaveLength(0)
  })
})


describe('revoked execution binding', () => {
  it('keeps the stored root readable but denies mapping and mutations after binding loss', async () => {
    const ctx = new Context()
    const store = new InMemoryVersionedObjectStore()
    await ctx.plugin(ctx => {
      ctx.provide('objectStore', store)
      ctx.provide('workspaceExecution', { pathFor: () => undefined })
    })
    try {
      await ctx.plugin(DshOssFileSystem, { workspacePrefix: 'tenant-a/workspace-1', executionRoot: '/workspace', defaultSandboxMode: 'workspace-write' })
      const root = await ctx.fs.resolve('/workspace')
      expect(await ctx.fs.stat(root)).toMatchObject({ type: 'directory' })
      expect(() => ctx.fs.processPath(root)).toThrow('no active execution mapping')
      const file = await ctx.fs.resolve('a.txt')
      await expect(ctx.fs.writeText(file, 'not published')).rejects.toMatchObject({ code: 'FS_PERMISSION_DENIED' })
      expect(await store.list('tenant-a/workspace-1/')).toHaveLength(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
