import { strict as assert } from 'node:assert'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { OssWorkspaceStore, WorkspaceCommitUnknown } from '../src/oss-workspace-store.ts'
import { ObjectStoreConflictError } from '../src/object-store.ts'
import { AliOssWorkspaceObjects, AppendPositionConflict, type AliOssClient, type WorkspaceObjects } from '../src/workspace-objects.ts'

const workspace = 'tenant-a/run-p0'
const key = `${workspace}/a.txt`
const other = `${workspace}/other.txt`
const bytes = (text: string) => new TextEncoder().encode(text)

class MemoryObjects implements WorkspaceObjects {
  readonly values = new Map<string, Uint8Array>()
  onAppend?: (commit: () => void) => Promise<void>

  async read(key: string, maxBytes: number): Promise<Uint8Array | undefined> {
    const body = this.values.get(key)
    if (body && body.byteLength > maxBytes) throw new Error('read limit')
    return body?.slice()
  }

  async create(key: string, body: Uint8Array): Promise<void> {
    if (this.values.has(key)) throw new Error('duplicate object key')
    this.values.set(key, body.slice())
  }

  async append(key: string, position: number, body: Uint8Array): Promise<void> {
    const commit = () => {
      const journal = this.values.get(key) ?? new Uint8Array()
      if (position !== journal.length) throw new AppendPositionConflict()
      this.values.set(key, Buffer.concat([journal, body]))
    }
    if (this.onAppend) await this.onAppend(commit)
    else commit()
  }
}

test('restores data and exact file guards from OSS records', async () => {
  const objects = new MemoryObjects()
  const workspaceStore = new OssWorkspaceStore(objects, workspace)
  const first = await workspaceStore.put(key, bytes('content'), { expectedVersion: null })
  const unrelated = await workspaceStore.put(other, bytes(''))
  const second = await workspaceStore.put(key, first.body, { expectedVersion: first.version })
  assert.notEqual(first.version, second.version)
  const restored = new OssWorkspaceStore(objects, workspace)
  assert.deepEqual(await restored.get(key), second)
  assert.deepEqual(await restored.get(other), unrelated)
  await assert.rejects(restored.put(key, bytes('stale'), { expectedVersion: first.version }), ObjectStoreConflictError)
  await restored.delete(key, { expectedVersion: second.version })
  assert.equal(await restored.get(key), undefined)
  const rebuilt = await restored.put(key, second.body, { expectedVersion: null })
  assert.notEqual(rebuilt.version, second.version)
})

test('only one writer commits at a shared position', async () => {
  const objects = new MemoryObjects()
  const a = new OssWorkspaceStore(objects, workspace)
  const b = new OssWorkspaceStore(objects, workspace)
  const ready = Promise.withResolvers<void>()
  let arrived = 0
  objects.onAppend = async commit => {
    if (++arrived === 2) ready.resolve()
    await ready.promise
    commit()
  }
  const race = await Promise.allSettled([
    a.put(key, bytes('a'), { expectedVersion: null }),
    b.put(key, bytes('b'), { expectedVersion: null }),
  ])
  const winners = race.filter(result => result.status === 'fulfilled')
  const losers = race.filter(result => result.status === 'rejected')
  assert.equal(winners.length, 1)
  assert.equal(losers.length, 1)
  assert.ok(losers[0].reason instanceof ObjectStoreConflictError)
  assert.deepEqual(await a.get(key), winners[0].value)
})

test('promotion fences an in-flight old projection and preserves earlier confirmed effects', async () => {
  const objects = new MemoryObjects()
  const previous = new OssWorkspaceStore(objects, workspace)
  const successor = new OssWorkspaceStore(objects, workspace)
  assert.equal(await previous.advanceGeneration(0), 1)
  await previous.publishProjection(1, [{ path: 'a.txt', expected: null, body: bytes('confirmed') }])
  const initial = (await previous.get(key))!
  const arrived = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  objects.onAppend = async commit => {
    objects.onAppend = undefined
    arrived.resolve()
    await resume.promise
    commit()
  }
  const old = previous.publishProjection(1, [{ path: 'a.txt', expected: initial.version, body: bytes('old') }])
  const rejected = assert.rejects(old, ObjectStoreConflictError)
  await arrived.promise
  assert.equal(await successor.advanceGeneration(1), 2)
  resume.resolve()
  await rejected
  await assert.rejects(previous.publishProjection(1, [{ path: 'a.txt', expected: initial.version, body: bytes('old') }]), ObjectStoreConflictError)
  assert.deepEqual(await successor.get(key), initial)
})

test('reconciles a lost success response without a duplicate append', async () => {
  const objects = new MemoryObjects()
  const workspaceStore = new OssWorkspaceStore(objects, workspace)
  let attempts = 0
  objects.onAppend = async commit => {
    attempts++
    commit()
    throw new Error('lost response')
  }
  const first = await workspaceStore.put(key, bytes('committed'))
  assert.equal(attempts, 1)
  assert.deepEqual(await workspaceStore.get(key), first)
})

test('keeps unresolved writes unknown and stops this supervisor from advancing', async () => {
  const objects = new MemoryObjects()
  const workspaceStore = new OssWorkspaceStore(objects, workspace)
  let attempts = 0
  objects.onAppend = async () => {
    attempts++
    throw new Error('unresolved response')
  }
  await assert.rejects(workspaceStore.put(key, bytes('unknown')), WorkspaceCommitUnknown)
  await assert.rejects(workspaceStore.advanceGeneration(0), WorkspaceCommitUnknown)
  assert.equal(attempts, 1)
})

test('rejects outside paths and fails closed on incomplete journal or bad content', async () => {
  const objects = new MemoryObjects()
  const workspaceStore = new OssWorkspaceStore(objects, workspace)
  await assert.rejects(workspaceStore.get('tenant-b/run-p0/a.txt'), /outside/)
  await workspaceStore.put(key, bytes('confirmed'))
  const contentKey = [...objects.values.keys()].find(key => key.includes('/content/'))!
  objects.values.set(contentKey, bytes('corrupted'))
  await assert.rejects(workspaceStore.get(key), /corrupted/)
  const journal = `${workspace}/commits.jsonl`
  objects.values.set(journal, objects.values.get(journal)!.slice(0, -1))
  await assert.rejects(workspaceStore.get(key), /incomplete/)
})

test('maps OSS positions, bounds reads and preserves unexpected errors', async () => {
  const body = Buffer.from('abc')
  const ok = { res: { status: 200, headers: {} }, content: body }
  const client: AliOssClient = {
    options: { retryMax: 0 },
    async get(_key, options) {
      assert.ok(options.headers.Range.startsWith('bytes=0-'))
      return ok
    },
    async head() { return { res: { status: 200, headers: { 'content-length': 0 } } } },
    async put(_key, data, options) {
      assert.deepEqual(data, body)
      assert.equal(options.headers['x-oss-forbid-overwrite'], 'true')
      return ok
    },
    async append(_key, data, options) {
      assert.deepEqual(data, body)
      if (options.position === '6') throw Object.assign(new Error('race'), { code: 'PositionNotEqualToLength' })
      return { ...ok, nextAppendPosition: '6' }
    },
  }
  const adapter = new AliOssWorkspaceObjects(client)
  assert.deepEqual(await adapter.read(key, 3), body)
  await adapter.create(key, body)
  await adapter.append(key, 3, body)
  await assert.rejects(adapter.append(key, 6, body), AppendPositionConflict)
  await assert.rejects(adapter.read(key, 2), /oversized/)
})
