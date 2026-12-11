import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import OSS from 'ali-oss'
import { AliOssWorkspaceObjects, AppendPositionConflict, ObjectStoreConflictError, OssWorkspaceStore, WorkspaceCommitUnknown } from '../src/index.ts'
import { assertAppendJournalBucketVersioning } from '../src/append-journal-preflight.mjs'

function required(name) {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

const endpoint = new URL(required('SEAMFOLD_P0_OSS_ENDPOINT'))
assert.equal(endpoint.protocol, 'https:', 'Use an HTTPS OSS test endpoint')
assert.equal(endpoint.username + endpoint.password + endpoint.search + endpoint.hash, '')
const base = required('SEAMFOLD_P0_OSS_PREFIX')
assert.match(base, /^[a-z0-9-]+(?:\/[a-z0-9-]+)*$/)
const workspace = `${base}/p0-${randomUUID()}`
const key = `${workspace}/sample.txt`
const bucket = required('SEAMFOLD_P0_OSS_BUCKET')
const ossClient = () => new OSS({
  endpoint: endpoint.href,
  bucket,
  region: required('SEAMFOLD_P0_OSS_REGION'),
  accessKeyId: required('SEAMFOLD_P0_OSS_ACCESS_KEY_ID'),
  accessKeySecret: required('SEAMFOLD_P0_OSS_ACCESS_KEY_SECRET'),
  stsToken: required('SEAMFOLD_P0_OSS_STS_TOKEN'),
  retryMax: 0,
  timeout: 10_000,
  authorizationV4: true,
})
const client = () => new AliOssWorkspaceObjects(ossClient())

// P0 relies on AppendObject's unversioned position-guard behavior. Check the
// operator-selected bucket before creating even a synthetic test object; do
// not try to change bucket configuration from this test credential.
const versioning = await ossClient().getBucketVersioning(bucket)
assertAppendJournalBucketVersioning(versioning)
console.log('P0 OSS preflight: bucket versioning is not enabled; the live tests use an isolated prefix')
const bytes = text => new TextEncoder().encode(text)

// Only creates synthetic records under a new prefix. Cleanup uses the separate
// identity and approval described in the experiment design.
console.log(`P0 test workspace prefix: ${workspace}`)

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
  assert.deepEqual(await successor.get(scopedKey), original)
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
  assert.deepEqual((await successor.readProjection(2)).files, [original])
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
