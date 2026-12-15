import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { posix } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { projectToolSchema, TOOL_ABORTED } from '@deepseek-ai/dsh-tools'
import * as FsPolicy from '@deepseek-ai/dsh-fs-observation-policy'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import * as BashEnv from '@deepseek-ai/dsh-shell-env'
import SandboxBashExecutor from '@deepseek-ai/dsh-bash-sandbox'
import SandboxPolicy, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { expect, it, vi } from 'vitest'
import DshOssFileSystem from '../src/dsh-filesystem.ts'
import { createProjectedDshProviders } from '../src/dsh-projected-execution.ts'
import { OssWorkspaceStore } from '../src/oss-workspace-store.ts'
import { WorkspaceExecutionSupervisor } from '../src/workspace-execution-supervisor.ts'
import { withDockerDesktopProbe } from './p0-gvisor-driver.mjs'
import { liveOssRequested, openNativeLiveOss } from './p0-native-live-oss.mjs'
import { createNativeEvidence } from './p0-native-evidence.mjs'
import { MemoryObjects } from './memory-objects.ts'

const observer = process.env.SEAMFOLD_P0_OBSERVER_WIN
const imageId = process.env.SEAMFOLD_P0_BASH_IMAGE_ID ?? 'sha256:87b525b5dc81d946c9c098e6ebab87aa7a1680906a584c5a84e3d591ec37273f'
const root = '/workspace'
const sessionId = brandString<SessionId>('p0-native-gvisor')
const commands = {
  read: '[[ -n "$BASH_VERSION" ]] && cat sample.txt; printf "%s\\n" "$(printf diagnostic)" >&2',
  create: "printf 'created\\n' > generated.txt",
  change: "printf 'keep\\nfrom-bash\\n' > sample.txt",
  nested: 'printf "%s\\n" "$PWD"; cat child.txt',
  readOnlyWrite: "printf 'must not publish\\n' > sample.txt",
  cancel: "printf 'before cancellation\\n' > cancelled.txt; printf 'p0-cancel-running\\n'; exec sleep 100",
  marker: "for dir in / /control /tmp /dev/shm; do if (printf denied > \"${dir%/}/p0-outside-marker\") 2>/dev/null; then exit 92; fi; done; printf 'mapping control' > mapping-marker.txt",
}

it.skipIf(!observer && !liveOssRequested)('runs native DSH Bash and workspace tools through one real gVisor execution path', async () => {
  if (!observer) throw new Error('SEAMFOLD_P0_OBSERVER_WIN is required')
  const live = liveOssRequested ? await openNativeLiveOss('a') : undefined
  const workspace = live?.workspace ?? 'fixture/p0-native'
  const evidence = createNativeEvidence({
    candidate: 'A', backend: live ? 'alibaba-oss' : 'memory', workspace, sessionId,
    imageId, root, filesystem: 'DshOssFileSystem', subprocess: 'ProjectedSubprocessRuntime',
  })
  await withDockerDesktopProbe(observer, {
    image: 'seamfold-p0-bash-probe:20261211',
    imageId,
  }, async ({ create }) => {
    const store = new OssWorkspaceStore(live?.client() ?? new MemoryObjects(), workspace)
    const generation = await store.advanceGeneration(0)
    const supervisor = new WorkspaceExecutionSupervisor(store, 30_000)
    const home = await mkdtemp(posix.join(tmpdir(), 'p0-native-gvisor-'))
    let active = true
    let allocated = 0
    let expectedMode = 'workspace-write'
    const cancelledCall = new AbortController()
    const pathFor = (key: string, path: string) => active && key === workspace ? posix.join(root, path) : undefined
    const validCommands = new Set<string>(Object.values(commands))
    const providers = createProjectedDshProviders({
      workspace, root, sessionId, supervisor, pathFor, generation: () => active ? generation : undefined,
      create: (call, projection, _executionId, output) => {
        expect(validCommands.has(call.argv[2]!)).toBe(true)
        expect(call.argv.slice(0, 2)).toEqual(['/bin/bash', '-c'])
        expect(call).toMatchObject({ mode: expectedMode, generation, cwd: call.argv[2] === commands.nested ? `${root}/nested` : root })
        const runningMarker = call.argv[2] === commands.cancel ? {
          text: 'p0-cancel-running',
          observed: () => cancelledCall.abort(new Error('synthetic foreground caller cancellation')),
        } : undefined
        return create(`native-${++allocated}`, call, projection, { output, runningMarker })
      },
    })
    const ctx = new Context()
    try {
      await ctx.plugin(ctx => {
        ctx.provide('objectStore', store)
        ctx.provide('workspaceExecution', { pathFor })
      })
      await ctx.plugin(DshOssFileSystem, { workspacePrefix: workspace, executionRoot: root, defaultSandboxMode: 'workspace-write' })
      await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, systemPrompt: { includeRuntimeContext: false } })
      await ctx.plugin(providers.ProjectedSandboxProvider)
      await ctx.plugin(providers.ProjectedSubprocessRuntime)
      await ctx.plugin(BashEnv, { dshHome: home })
      await ctx.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot: root })
      await ctx.plugin(SandboxBashExecutor, { cwd: root, timeoutMs: 90_000 })
      await ctx.plugin(FsPolicy)
      await ctx.plugin(ToolFs, { applyPatch: false, readImage: false })
      await ctx.plugin(ToolBash, { enableRunInBackground: false, promoteOnTimeout: false })
      const harness = await mountAgentLoopTestHarness(ctx)
      const agent = await harness.create(sessionId, {}, { cwd: root })
      let count = 0
      const call = async (name: string, args: unknown, signal = new AbortController().signal) => {
        const callId = brandString<ToolCallId>(`gvisor-${++count}`)
        const result = await executeModelToolFixture(ctx, {
          name, arguments: args, agent, signal, callId,
        })
        evidence.recordCall(callId, name, result)
        return result
      }
      const bash = (command: string, workdir?: string) => call('bash', {
        command, description: 'Exercise the real gVisor projection', ...(workdir ? { workdir } : {}),
      })
      const tools = ctx.tools.getAll(agent).map(definition => projectToolSchema(definition, true)).sort((a, b) => a.name.localeCompare(b.name, 'en'))
      const schema = `${JSON.stringify(tools, null, 2)}\n`
      await expect(schema).toMatchFileSnapshot('./seamfold-p0-tool-schemas.json')
      const sample = `${workspace}/sample.txt`

      expect((await call('write', { file_path: 'sample.txt', content: 'keep\ninitial\n' })).isError).toBe(false)
      const readInitial = await bash(commands.read)
      expect(readInitial.error).toBeUndefined()
      expect(readInitial.value).toMatchObject({ exitCode: 0, stdout: { text: 'keep\ninitial\n' }, stderr: { text: 'diagnostic\n' } })
      evidence.file('write-bash-read', 'sample.txt', (await store.get(sample))!)
      expect((await call('read', { file_path: 'sample.txt' })).isError).toBe(false)
      expect((await call('edit', { file_path: 'sample.txt', old_string: 'initial', new_string: 'edited' })).isError).toBe(false)
      expect((await bash(commands.read)).value).toMatchObject({ exitCode: 0, stdout: { text: 'keep\nedited\n' } })
      const edited = (await store.get(sample))!
      evidence.file('edit-bash-read', 'sample.txt', edited)
      expect(await bash(commands.create)).toMatchObject({ isError: false, value: { exitCode: 0 } })
      expect(JSON.stringify((await call('read', { file_path: 'generated.txt' })).content)).toContain('created')
      evidence.file('bash-create-read', 'generated.txt', (await store.get(`${workspace}/generated.txt`))!)
      expect((await call('read', { file_path: 'sample.txt' })).isError).toBe(false)
      expect(await bash(commands.change)).toMatchObject({ isError: false, value: { exitCode: 0 } })
      expect((await call('edit', { file_path: 'sample.txt', old_string: 'keep', new_string: 'stale' })).error)
        .toMatchObject({ info: { code: 'FS_STALE_VERSION' } })
      expect(await call('read', { file_path: 'sample.txt' })).toMatchObject({
        isError: false, value: { lines: [
          { number: 1, text: 'keep' }, { number: 2, text: 'from-bash' },
        ] },
      })
      const updated = (await store.get(sample))!
      expect(new TextDecoder().decode(updated.body)).toBe('keep\nfrom-bash\n')
      expect(updated.version).not.toBe(edited.version)
      evidence.file('bash-update-stale-edit', 'sample.txt', updated)
      expect(await store.activeExecution()).toBeUndefined()

      const priorVersion = updated.version
      setSandboxMode(agent.session, 'read-only')
      expectedMode = 'read-only'
      expect((await bash(commands.read)).value).toMatchObject({ exitCode: 0, stdout: { text: 'keep\nfrom-bash\n' } })
      const readOnlyWrite = await bash(commands.readOnlyWrite)
      expect(readOnlyWrite.value).toMatchObject({ exitCode: 1, sandbox: { mode: 'read-only', denied: true, enforcement: 'full' } })
      expect((await store.get(`${workspace}/sample.txt`))?.version).toBe(priorVersion)
      expect(await store.activeExecution()).toBeUndefined()
      setSandboxMode(agent.session, 'workspace-write')
      expectedMode = 'workspace-write'

      expect((await call('write', { file_path: 'nested/child.txt', content: 'nested sample\n' })).isError).toBe(false)
      const nested = await bash(commands.nested, `${root}/nested`)
      expect(nested.error, JSON.stringify(nested.error)).toBeUndefined()
      expect(nested.value).toMatchObject({
        exitCode: 0, stdout: { text: `${root}/nested\nnested sample\n` },
      })
      const marker = `${workspace}/mapping-marker.txt`
      const beforeControl = allocated
      const positive = await bash(commands.marker)
      expect(positive.error, positive.error?.message).toBeUndefined()
      expect(positive.value).toMatchObject({ exitCode: 0 })
      expect(allocated).toBe(beforeControl + 1)
      const control = (await store.get(marker))!
      expect(Buffer.from(control.body).toString()).toBe('mapping control')
      evidence.file('mapping-positive-control', 'mapping-marker.txt', control)
      await store.delete(marker)

      const cancelKey = `${workspace}/cancelled.txt`
      const beforeCancel = allocated
      expect(await store.get(cancelKey)).toBeUndefined()
      const cancelled = await call('bash', {
        command: commands.cancel, description: 'Cancel a running foreground gVisor command',
      }, cancelledCall.signal)
      expect(cancelledCall.signal.aborted).toBe(true)
      expect(cancelled).toMatchObject({ isError: true, error: { info: { code: TOOL_ABORTED } } })
      await vi.waitFor(async () => {
        expect(await store.activeExecution()).toBeUndefined()
      }, { timeout: 40_000, interval: 250 })
      expect(allocated).toBe(beforeCancel + 1)
      expect(await call('read', { file_path: 'cancelled.txt' })).toMatchObject({
        isError: false, value: { lines: [{ number: 1, text: 'before cancellation' }] },
      })
      const cancelledWrite = (await store.get(cancelKey))!
      evidence.file('cancel-after-write', 'cancelled.txt', cancelledWrite)

      await ctx.workingDirectory.set(agent, `${root}/nested`)
      await store.delete(`${workspace}/nested/child.txt`)
      expect(await ctx.fs.stat(await ctx.fs.resolve(root))).toMatchObject({ type: 'directory' })
      active = false
      const beforeDenied = allocated
      const spawn = vi.spyOn(ctx.subprocess, 'spawn')
      expect(await bash(commands.marker)).toMatchObject({ isError: true, error: { info: { code: 'FS_PERMISSION_DENIED' } } })
      expect(spawn).not.toHaveBeenCalled()
      expect(ctx.workingDirectory.get(agent.session)).toBe(`${root}/nested`)
      expect(allocated).toBe(beforeDenied)
      expect(await store.get(marker)).toBeUndefined()
      expect(await store.activeExecution()).toBeUndefined()
      evidence.report(schema, { rejectedStarts: 0, controlStarts: 1, cwdAfterRejection: `${root}/nested` }, allocated)
    } finally {
      await ctx.fiber.dispose()
      await rm(home, { recursive: true })
    }
  })
}, 900_000)
