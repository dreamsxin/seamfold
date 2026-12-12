import assert from 'node:assert/strict'
import { OssWorkspaceStore, WorkspaceExecutionBlocked, WorkspaceExecutionSupervisor } from '../../../../providers/oss-fs/src/index.ts'
import { MemoryObjects } from '../../../../providers/oss-fs/tests/memory-objects.ts'
import { withDockerDesktopProbe } from './p0-gvisor-driver.mjs'

// Operator-run, fixed synthetic smoke test. No Pod receives node credentials.
const payloads = {
  write: 'printf updated > data.txt; (echo descendant-live; exec sleep 60) & sleep 0.2; exit 7',
  read: 'test "$(cat data.txt)" = updated; if (printf denied > data.txt) 2>/dev/null; then exit 99; fi',
  abort: 'printf cancelled > data.txt; echo cancellation-write-complete; exec sleep 60',
  invalid: 'ln -s data.txt alias; printf must-not-publish > data.txt',
}

await withDockerDesktopProbe(process.argv[2], {
  image: 'docker.io/library/alpine:3',
  imageId: 'sha256:444018b91268b305464e953ed17c2a36d0ef10f23f4a621e1f12a922272a73cd',
}, async ({ create }) => {
  const store = new OssWorkspaceStore(new MemoryObjects(), 'synthetic/p0')
  const generation = await store.advanceGeneration(0)
  const key = 'synthetic/p0/data.txt'
  const original = await store.put(key, Buffer.from('original'))
  const supervisor = new WorkspaceExecutionSupervisor(store, 25_000)
  const run = (name, mode, cancellation) => supervisor.run({
    generation, mode, signal: cancellation?.signal ?? AbortSignal.timeout(35_000),
    create: projection => create(name, { mode, cwd: '/workspace', argv: ['/bin/sh', '-ec', payloads[name]] }, projection, {
      cancellation, expectedLog: name === 'write' ? /descendant-live/ : undefined,
    }),
  })
  assert.equal((await run('write', 'workspace-write')).exitCode, 7)
  const updated = await store.get(key)
  assert.equal(Buffer.from(updated.body).toString(), 'updated')
  assert.notEqual(updated.version, original.version)
  assert.equal((await run('read', 'read-only')).exitCode, 0)
  assert.equal((await store.get(key)).version, updated.version)
  const cancel = new AbortController()
  const timeout = setTimeout(() => cancel.abort(new Error('cancellation probe did not reach the write')), 35_000)
  try {
    await assert.rejects(run('abort', 'workspace-write', cancel), /synthetic user cancellation/)
  } finally {
    clearTimeout(timeout)
  }
  assert.equal(Buffer.from((await store.get(key)).body).toString(), 'cancelled')
  assert.equal(await store.activeExecution(), undefined)
  const committed = await store.get(key)
  await assert.rejects(run('invalid', 'workspace-write'), error =>
    error instanceof WorkspaceExecutionBlocked && /unsupported or oversized projection file/.test(error.cause.message))
  assert.deepEqual(await store.get(key), committed)
  assert.ok(await store.activeExecution())
  console.log('gVisor supervisor: nonzero exit, read-only denial, cancellation, and invalid projection rejection passed')
})
