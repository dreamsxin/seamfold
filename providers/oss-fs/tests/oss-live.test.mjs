import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { AppendPositionConflict, ObjectStoreConflictError, OssWorkspaceStore, WorkspaceCommitUnknown } from '../src/index.ts'
import { openLiveOssFixture } from './live-oss-fixture.mjs'

const { workspace, client } = await openLiveOssFixture('storage')
const key = `${workspace}/sample.txt`
const bytes = text => new TextEncoder().encode(text)

function assertVersionedObject(actual, expected) {
  assert.ok(actual)
  assert.deepEqual({ ...actual, body: Buffer.from(actual.body) }, { ...expected, body: Buffer.from(expected.body) })
}

test('OSS rejects a second writer creating an existing immutable object', async () => {
  const first = client()
  const second = client()
  const objectKey = `${workspace}/conditional-create`
  await first.create(objectKey, bytes('original'))
  await assert.rejects(second.create(objectKey, bytes('replacement')), { code: 'FileAlreadyExists' })
  assert.equal(new TextDecoder().decode(await second.read(objectKey, 64)), 'original')
})

test('OSS serializes independent appends at the same position', async () => {
  const first = client()
  const second = client()
  const raceKey = `${workspace}/position-probe`
  await first.append(raceKey, 0, bytes('initial\n'))
  const position = bytes('initial\n').byteLength
  const race = await Promise.allSettled([
    first.append(raceKey, position, bytes('writer-a\n')),
    second.append(raceKey, position, bytes('writer-b\n')),
  ])
  assert.equal(race.filter(result => result.status === 'fulfilled').length, 1)
  const rejected = race.find(result => result.status === 'rejected')
  assert.ok(rejected?.reason instanceof AppendPositionConflict)
  const winner = race[0].status === 'fulfilled' ? 'a' : 'b'
  const read = await second.read(raceKey, 64)
  assert.equal(new TextDecoder().decode(read), `initial\nwriter-${winner}\n`)
})

test('a fresh OSS reader sees a reconciled commit and a new version after rewriting the same bytes', async () => {
  const first = client()
  const second = client()
  let attempts = 0
  const lostResponse = {
    read: first.read.bind(first),
    create: first.create.bind(first),
    async append(...args) {
      attempts++
      await first.append(...args)
      throw new Error('synthetic lost acknowledgement after a real OSS append')
    },
  }
  const original = await new OssWorkspaceStore(lostResponse, workspace).put(key, bytes('fixture'), { expectedVersion: null })
  const reopened = new OssWorkspaceStore(second, workspace)
  assert.equal(attempts, 2)
  const read = await reopened.get(key)
  assert.equal(read?.version, original.version)
  assert.equal(new TextDecoder().decode(read?.body), 'fixture')
  const rewritten = await reopened.put(key, original.body, { expectedVersion: original.version })
  assert.notEqual(rewritten.version, original.version)
  await assert.rejects(reopened.put(key, bytes('stale'), { expectedVersion: original.version }), ObjectStoreConflictError)
  const empty = await reopened.put(`${workspace}/empty.txt`, bytes(''))
  assert.equal((await reopened.get(empty.key))?.body.byteLength, 0)
})

test('independent writers cannot both replace the same observed logical version', async () => {
  const scopedWorkspace = `${workspace}/conditional-write`
  const scopedKey = `${scopedWorkspace}/sample.txt`
  const first = new OssWorkspaceStore(client(), scopedWorkspace)
  const second = new OssWorkspaceStore(client(), scopedWorkspace)
  const initial = await first.put(scopedKey, bytes('initial'), { expectedVersion: null })
  assert.equal((await second.get(scopedKey))?.version, initial.version)

  const guard = { expectedVersion: initial.version }
  const results = await Promise.allSettled([
    first.put(scopedKey, bytes('writer-a'), guard),
    second.put(scopedKey, bytes('writer-b'), guard),
  ])
  const [winner] = results.filter(result => result.status === 'fulfilled')
  const failures = results.filter(result => result.status === 'rejected')
  assert.equal(failures.length, 1)
  assert.ok(failures[0].reason instanceof ObjectStoreConflictError)
  assert.ok(winner)
  assert.notEqual(winner.value.version, initial.version)
  const reopened = new OssWorkspaceStore(client(), scopedWorkspace)
  assertVersionedObject(await reopened.get(scopedKey), winner.value)
})

test('an unresolved real OSS reservation blocks projection and fencing until reconciled', async () => {
  const scopedWorkspace = `${workspace}/reservation`
  const scopedKey = `${scopedWorkspace}/sample.txt`
  const first = client()
  const second = client()
  const initial = new OssWorkspaceStore(first, scopedWorkspace)
  assert.equal(await initial.advanceGeneration(0), 1)
  const original = await initial.put(scopedKey, bytes('version-one'))
  const ready = await initial.readProjection(1)
  let appends = 0
  const interruptedWriter = new OssWorkspaceStore({
    read: first.read.bind(first),
    create: first.create.bind(first),
    async append(...args) {
      if (++appends === 2) throw new Error('synthetic transport interruption before sending publication')
      await first.append(...args)
    },
  }, scopedWorkspace)
  let reservation
  await assert.rejects(interruptedWriter.publishProjection(1, [{
    path: 'sample.txt', expected: original.version, body: bytes('unpublished'),
  }]), error => {
    if (!(error instanceof WorkspaceCommitUnknown)) return false
    reservation = error.operationId
    return true
  })
  assert.equal(appends, 2)
  assert.ok(reservation)
  const successor = new OssWorkspaceStore(second, scopedWorkspace)
  assertVersionedObject(await successor.get(scopedKey), original)
  await assert.rejects(successor.readProjection(1), WorkspaceCommitUnknown)
  await assert.rejects(successor.assertProjectionCurrent(ready.revision), WorkspaceCommitUnknown)
  await assert.rejects(successor.advanceGeneration(1), WorkspaceCommitUnknown)

  // This synthetic caller has no child process. The interrupted writer above
  // returned, and the withheld publication can no longer be delivered.
  await successor.abandonReservation(reservation)
  assert.equal(await successor.advanceGeneration(1), 2)
  await assert.rejects(initial.publishProjection(1, [{
    path: 'sample.txt', expected: original.version, body: bytes('stale writer'),
  }]), ObjectStoreConflictError)
  const { files } = await successor.readProjection(2)
  assert.equal(files.length, 1)
  assertVersionedObject(files[0], original)
})

test('independent OSS clients serialize and recover a workspace execution claim', async () => {
  const scopedWorkspace = `${workspace}/execution`
  const first = new OssWorkspaceStore(client(), scopedWorkspace)
  const second = new OssWorkspaceStore(client(), scopedWorkspace)
  const generation = await first.advanceGeneration(0)
  const ids = [randomUUID(), randomUUID()]
  const claims = await Promise.allSettled([
    first.claimExecution(generation, ids[0]), second.claimExecution(generation, ids[1]),
  ])
  assert.equal(claims.filter(({ status }) => status === 'fulfilled').length, 1)
  const owner = ids[claims[0].status === 'fulfilled' ? 0 : 1]
  const restarted = new OssWorkspaceStore(client(), scopedWorkspace)
  assert.deepEqual(await restarted.activeExecution(), { generation, executionId: owner })
  await assert.rejects(restarted.advanceGeneration(generation), ObjectStoreConflictError)
  await restarted.releaseExecution(generation, owner)
  assert.equal(await first.activeExecution(), undefined)
  assert.equal(await first.advanceGeneration(generation), generation + 1)
})
