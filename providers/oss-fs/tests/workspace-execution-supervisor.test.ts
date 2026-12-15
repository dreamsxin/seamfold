import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { ObjectStoreConflictError } from '../src/object-store.ts'
import { OssWorkspaceStore, WorkspaceCommitUnknown } from '../src/oss-workspace-store.ts'
import { type ProjectedExecution, WorkspaceExecutionBlocked, WorkspaceExecutionSupervisor } from '../src/workspace-execution-supervisor.ts'
import type { ObservedProjectionFile } from '../src/workspace-projection.ts'
import { MemoryObjects } from './memory-objects.ts'

const prefix = 'test-tenant/test-workspace'
const key = `${prefix}/example.txt`
const bytes = (value: string) => new TextEncoder().encode(value)
const before: ObservedProjectionFile = { path: 'example.txt', body: bytes('before'), device: 1n, inode: 1n, ctimeNs: 10n }
const after: ObservedProjectionFile = { ...before, body: bytes('after'), ctimeNs: 11n }

async function fixture() {
  const objects = new MemoryObjects()
  const store = new OssWorkspaceStore(objects, prefix)
  const independent = new OssWorkspaceStore(objects, prefix)
  const generation = await store.advanceGeneration(0)
  const seed = await store.put(key, before.body)
  return { objects, store, independent, generation, seed, supervisor: new WorkspaceExecutionSupervisor(store, 1_000) }
}

function driver(overrides: Partial<ProjectedExecution<number>> = {}): ProjectedExecution<number> {
  return {
    prepare: async () => [before],
    execute: async () => 0,
    stopAndConfirm: async () => true,
    capture: async () => [after],
    dispose: async () => {},
    ...overrides,
  }
}

test('an authoritative claim serializes independent supervisors and survives a new store instance', async () => {
  const { store, independent, generation } = await fixture()
  const ids = [randomUUID(), randomUUID()]
  const claims = await Promise.allSettled([store.claimExecution(generation, ids[0]!), independent.claimExecution(generation, ids[1]!)])
  assert.equal(claims.filter(({ status }) => status === 'fulfilled').length, 1)
  const owner = ids[claims[0]?.status === 'fulfilled' ? 0 : 1]!
  const stranger = ids.find(id => id !== owner)!
  assert.deepEqual(await independent.activeExecution(), { generation, executionId: owner })
  await assert.rejects(independent.advanceGeneration(generation), ObjectStoreConflictError)
  await assert.rejects(independent.releaseExecution(generation, stranger), ObjectStoreConflictError)
  await assert.rejects(independent.readProjection(generation), ObjectStoreConflictError)
  await assert.rejects(independent.publishProjection(generation, [{ path: 'example.txt', expected: null, body: bytes('bad') }]), ObjectStoreConflictError)
  assert.equal((await independent.readProjection(generation, owner)).files.length, 1)
  await independent.releaseExecution(generation, owner)
  assert.equal(await store.activeExecution(), undefined)
  assert.equal(await store.advanceGeneration(generation), generation + 1)
})

test('returns a nonzero command status after confirmed quiescence, publication and release', async () => {
  const { supervisor, independent, generation, seed } = await fixture()
  const steps: string[] = []
  const exitCode = await supervisor.run({ generation, mode: 'workspace-write', create: (projection, executionId) => {
    assert.deepEqual(projection.files, [seed])
    return driver({
      prepare: async () => { steps.push('prepare'); return [before] },
      execute: async () => {
        steps.push('execute')
        assert.deepEqual(await independent.activeExecution(), { generation, executionId })
        return 7
      },
      stopAndConfirm: async () => { steps.push('quiescent'); return true },
      capture: async () => {
        steps.push('capture')
        assert.deepEqual(await independent.get(key), seed)
        return [after]
      },
      dispose: async () => {
        steps.push('dispose')
        assert.deepEqual((await independent.get(key))?.body, after.body)
        assert.equal((await independent.activeExecution())?.executionId, executionId)
      },
    })
  } })
  assert.equal(exitCode, 7)
  assert.deepEqual(steps, ['prepare', 'execute', 'quiescent', 'capture', 'dispose'])
  assert.equal(await independent.activeExecution(), undefined)
})

test('rejects a stale or mismatched seed before starting the command', async () => {
  const { supervisor, independent, generation } = await fixture()
  let disposals = 0
  const attempt = (prepare: ProjectedExecution<number>['prepare']) => supervisor.run({
    generation,
    mode: 'workspace-write',
    create: () => driver({
      prepare,
      execute: () => assert.fail('must not execute'),
      capture: () => assert.fail('must not capture an unstarted command'),
      dispose: async () => { disposals++ },
    }),
  })
  await assert.rejects(attempt(async () => [{ ...before, body: bytes('wrong') }]), /baseline differs/)
  await assert.rejects(attempt(async () => {
    await independent.put(`${prefix}/raced.txt`, bytes('raced'))
    return [before]
  }), /projection revision changed/)
  assert.equal(disposals, 2)
  assert.equal(await independent.activeExecution(), undefined)
})

test('handles cancellation with an independent cleanup signal and publishes confirmed effects', async () => {
  const { supervisor, independent, generation } = await fixture()
  const cancellation = new AbortController()
  const reason = new Error('caller cancelled')
  await assert.rejects(supervisor.run({ generation, mode: 'workspace-write', signal: cancellation.signal, create: () => driver({
    execute: async signal => { cancellation.abort(reason); signal.throwIfAborted(); return 0 },
    stopAndConfirm: async signal => { assert.equal(signal.aborted, false); return true },
    capture: async signal => { assert.equal(signal.aborted, false); return [after] },
  }) }), error => error === reason)
  assert.deepEqual((await independent.get(key))?.body, after.body)
  assert.equal(await independent.activeExecution(), undefined)
})

test('holds the workspace when runtime cleanup is unconfirmed or a read-only volume changed', async () => {
  for (const mode of ['workspace-write', 'read-only'] as const) {
    const { supervisor, independent, generation, seed } = await fixture()
    await assert.rejects(supervisor.run({ generation, mode, create: () => driver({
      stopAndConfirm: async () => mode === 'read-only',
      capture: async () => {
        assert.equal(mode, 'read-only', 'must not capture a potentially live volume')
        return [after]
      },
      dispose: () => assert.fail('must preserve evidence'),
    }) }), WorkspaceExecutionBlocked)
    assert.deepEqual(await independent.get(key), seed)
    assert.ok(await independent.activeExecution())
    await assert.rejects(independent.advanceGeneration(generation), ObjectStoreConflictError)
  }
})

test('keeps the execution and an unresolved publication blocked across restart', async () => {
  const { supervisor, independent, generation, seed, objects } = await fixture()
  await assert.rejects(supervisor.run({ generation, mode: 'workspace-write', create: () => driver({
    capture: async () => {
      let count = 0
      objects.onAppend = async append => {
        if (++count === 1) append()
        else throw new Error('publication acknowledgement missing')
      }
      return [after]
    },
    dispose: () => assert.fail('must preserve evidence'),
  }) }), error => error instanceof WorkspaceExecutionBlocked && error.cause instanceof WorkspaceCommitUnknown)
  assert.deepEqual(await independent.get(key), seed)
  assert.ok(await independent.activeExecution())
  await assert.rejects(independent.claimExecution(generation, randomUUID()), WorkspaceCommitUnknown)
})

test('reserves room to release an execution when a competing write reaches the journal limit', async () => {
  const { objects, store, independent, generation } = await fixture()
  const owner = randomUUID()
  await store.claimExecution(generation, owner)
  const journal = `${prefix}/commits.jsonl`
  const claimedSize = objects.values.get(journal)!.length
  const copy = new MemoryObjects()
  for (const [key, value] of objects.values) copy.values.set(key, value.slice())
  await new OssWorkspaceStore(copy, prefix).put(`${prefix}/x`, bytes('large'))
  const shortPublicationSize = copy.values.get(journal)!.length
  const hugePath = `${prefix}/${'x'.repeat(4 * 1024 * 1024 - shortPublicationSize - 8)}`
  await assert.rejects(independent.put(hugePath, bytes('large')), /journal exceeds the size limit/)
  assert.equal(objects.values.get(journal)?.length, claimedSize)
  assert.deepEqual(await independent.activeExecution(), { generation, executionId: owner })
  await store.releaseExecution(generation, owner)
  assert.equal(await independent.activeExecution(), undefined)
})
