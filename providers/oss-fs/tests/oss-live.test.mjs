import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import OSS from 'ali-oss'
import { AliOssWorkspaceObjects, AppendPositionConflict, ObjectStoreConflictError, OssWorkspaceStore } from '../src/index.ts'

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
const client = () => new AliOssWorkspaceObjects(new OSS({
  endpoint: endpoint.href,
  bucket: required('SEAMFOLD_P0_OSS_BUCKET'),
  region: required('SEAMFOLD_P0_OSS_REGION'),
  accessKeyId: required('SEAMFOLD_P0_OSS_ACCESS_KEY_ID'),
  accessKeySecret: required('SEAMFOLD_P0_OSS_ACCESS_KEY_SECRET'),
  stsToken: required('SEAMFOLD_P0_OSS_STS_TOKEN'),
  retryMax: 0,
  timeout: 10_000,
  authorizationV4: true,
}))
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
