import { strict as assert } from 'node:assert'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { OssWorkspaceStore, WorkspaceCommitUnknown } from '../src/oss-workspace-store.ts'
import { ObjectStoreConflictError } from '../src/object-store.ts'
import { WorkspacePathError } from '../src/path.ts'
import { projectionChanges } from '../src/workspace-projection.ts'
import { AliOssWorkspaceObjects, AppendPositionConflict, type AliOssClient } from '../src/workspace-objects.ts'

import { MemoryObjects } from './memory-objects.ts'

const workspace = 'tenant-a/run-p0'
const key = `${workspace}/a.txt`
const other = `${workspace}/other.txt`
const bytes = (text: string) => new TextEncoder().encode(text)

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
    if (++arrived === 2) {
      objects.onAppend = undefined
      ready.resolve()
    }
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
  assert.ok(losers[0]?.reason instanceof ObjectStoreConflictError)
  assert.deepEqual(await a.get(key), winners[0]?.value)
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

test('hydrates one confirmed revision and rejects it for launch after a concurrent rewrite', async () => {
  const objects = new MemoryObjects()
  const source = new OssWorkspaceStore(objects, workspace)
  const writer = new OssWorkspaceStore(objects, workspace)
  await assert.rejects(source.readProjection(0), ObjectStoreConflictError)
  assert.equal(await writer.advanceGeneration(0), 1)
  const empty = await source.readProjection(1)
  assert.deepEqual(empty.files, [])
  await source.assertProjectionCurrent(empty.revision)
  assert.equal(empty.revision.workspace, workspace)

  const original = await writer.put(key, bytes('seed'))
  const untouched = await writer.put(other, bytes('untouched'))
  const preparing = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const delayedStore = new OssWorkspaceStore({
    async read(objectKey, maxBytes) {
      if (objectKey.startsWith(`${workspace}/content/`)) {
        preparing.resolve()
        await resume.promise
      }
      return objects.read(objectKey, maxBytes)
    },
    create: objects.create.bind(objects),
    append: objects.append.bind(objects),
  }, workspace)
  const projection = delayedStore.readProjection(1)
  await preparing.promise
  try {
    const rewritten = await writer.put(key, original.body, { expectedVersion: original.version })
    assert.notEqual(rewritten.version, original.version)
  } finally {
    resume.resolve()
  }
  const stale = await projection
  assert.deepEqual(stale.files, [original, untouched])
  await assert.rejects(source.assertProjectionCurrent(stale.revision), ObjectStoreConflictError)
  const current = await source.readProjection(1)
  await source.assertProjectionCurrent(current.revision)
  assert.deepEqual(current.files, [await writer.get(key), untouched])
  await assert.rejects(source.assertProjectionCurrent({ ...current.revision, workspace: 'other-workspace' }), ObjectStoreConflictError)
  await writer.advanceGeneration(1)
  await assert.rejects(source.assertProjectionCurrent(current.revision), ObjectStoreConflictError)
  await assert.rejects(source.readProjection(1), ObjectStoreConflictError)
})

test('rejects oversized projections before downloading any file content', async () => {
  const objects = new MemoryObjects()
  const writer = new OssWorkspaceStore(objects, workspace)
  await writer.advanceGeneration(0)
  const body = new Uint8Array(8 * 1024 * 1024)
  for (let index = 0; index < 5; index++) await writer.put(`${workspace}/file-${index}`, body)
  const reader = new OssWorkspaceStore({
    async read(objectKey, maxBytes) {
      assert.ok(!objectKey.startsWith(`${workspace}/content/`), 'oversized projection fetched content')
      return objects.read(objectKey, maxBytes)
    },
    create: objects.create.bind(objects),
    append: objects.append.bind(objects),
  }, workspace)
  await assert.rejects(reader.readProjection(1), /projection exceeds its size limit/)
})

test('publishes observed same-byte rewrites and preserves versions of untouched files', async () => {
  const store = new OssWorkspaceStore(new MemoryObjects(), workspace)
  await store.advanceGeneration(0)
  const original = await store.put(key, bytes('original'))
  const untouched = await store.put(other, bytes('untouched'))
  const removed = await store.put(`${workspace}/remove.txt`, bytes('remove'))
  const projection = await store.readProjection(1)
  const before = projection.files.map((file, index) => ({
    path: file.key.slice(workspace.length + 1), body: file.body, device: 1n, inode: BigInt(index + 1), ctimeNs: 100n,
  }))
  const after = before.filter(({ path }) => path !== 'remove.txt').map(file =>
    file.path === 'a.txt' ? { ...file, ctimeNs: 101n } : file,
  )
  const added = { path: 'new.txt', body: Buffer.from('new'), device: 1n, inode: 4n, ctimeNs: 101n }
  const effects = projectionChanges(projection, before, [...after, added])
  assert.deepEqual(effects, [
    { path: 'a.txt', expected: original.version, body: original.body },
    { path: 'remove.txt', expected: removed.version, body: null },
    { path: 'new.txt', expected: null, body: bytes('new') },
  ])
  added.body.fill(0)
  await store.publishProjection(1, effects)
  const rewritten = await store.get(key)
  assert.notEqual(rewritten?.version, original.version)
  assert.deepEqual(rewritten?.body, original.body)
  assert.deepEqual(await store.get(other), untouched)
  assert.equal(await store.get(removed.key), undefined)
  assert.deepEqual((await store.get(`${workspace}/new.txt`))?.body, bytes('new'))
  await assert.rejects(store.put(key, bytes('stale'), { expectedVersion: original.version }), ObjectStoreConflictError)
})

test('does not derive publication effects from an invalid projection capture', async () => {
  const store = new OssWorkspaceStore(new MemoryObjects(), workspace)
  await store.advanceGeneration(0)
  const file = await store.put(key, bytes('base'))
  const projection = await store.readProjection(1)
  const before = { path: 'a.txt', body: file.body, device: 1n, inode: 1n, ctimeNs: 100n }
  assert.deepEqual(projectionChanges(projection, [before], [before]), [])
  assert.throws(() => projectionChanges(projection, [], []), /baseline file set/)
  assert.throws(() => projectionChanges(projection, [{ ...before, body: bytes('wrong') }], []), /baseline differs/)
  assert.throws(() => projectionChanges(projection, [before], [before, before]), /duplicate path/)
  assert.throws(() => projectionChanges(projection, [before], [{ ...before, path: '../outside' }]), WorkspacePathError)
  assert.throws(() => projectionChanges(projection, [before], [{ ...before, device: 2n }]), /device or clock changed/)
  assert.throws(() => projectionChanges(projection, [before], [{ ...before, ctimeNs: 99n }]), /device or clock changed/)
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
  assert.equal(attempts, 2)
  assert.deepEqual(await workspaceStore.get(key), first)
})

test('retains an unresolved publication across supervisor restart', async () => {
  const objects = new MemoryObjects()
  const workspaceStore = new OssWorkspaceStore(objects, workspace)
  let attempts = 0
  objects.onAppend = async commit => {
    if (++attempts === 1) commit()
    else throw new Error('unresolved publication response')
  }
  let operationId: string | undefined
  await assert.rejects(workspaceStore.put(key, bytes('unknown')), error => {
    if (!(error instanceof WorkspaceCommitUnknown)) return false
    operationId = error.operationId
    return true
  })
  const recovered = new OssWorkspaceStore(objects, workspace)
  assert.equal(await recovered.get(key), undefined)
  await assert.rejects(recovered.advanceGeneration(0), WorkspaceCommitUnknown)
  await assert.rejects(recovered.readProjection(1), WorkspaceCommitUnknown)
  await assert.rejects(recovered.put(other, bytes('another write')), WorkspaceCommitUnknown)
  assert.equal(attempts, 2)
  assert.ok(operationId)
  await assert.rejects(recovered.abandonReservation('wrong-operation'), ObjectStoreConflictError)
  objects.onAppend = undefined
  await recovered.abandonReservation(operationId)
  assert.equal(await recovered.advanceGeneration(0), 1)
  assert.equal(await recovered.get(key), undefined)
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
      assert.match(options.headers.Range ?? '', /^bytes=0-/)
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
