import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { projectToolSchema } from '@deepseek-ai/dsh-tools'
import * as FsPolicy from '@deepseek-ai/dsh-fs-observation-policy'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import * as BashEnv from '@deepseek-ai/dsh-shell-env'
import SandboxBashExecutor from '@deepseek-ai/dsh-bash-sandbox'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { expect, it, vi } from 'vitest'
import DshOssFileSystem from '../src/dsh-filesystem.ts'
import { createProjectedDshProviders, type ProjectedBashCall } from '../src/dsh-projected-execution.ts'
import { OssWorkspaceStore } from '../src/oss-workspace-store.ts'
import { WorkspaceExecutionSupervisor } from '../src/workspace-execution-supervisor.ts'
import { MemoryObjects } from './memory-objects.ts'

const root = '/workspace'
const workspace = 'fixture/p0'
const sessionId = brandString<SessionId>('p0-projected-dsh')
const sample = `${workspace}/sample.txt`
const encode = (text: string) => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes)
const policy: SandboxPolicy = { mode: 'workspace-write', workspaceRoot: root, sessionId }

async function fixture() {
  const store = new OssWorkspaceStore(new MemoryObjects(), workspace)
  const boundGeneration = await store.advanceGeneration(0)
  const supervisor = new WorkspaceExecutionSupervisor(store, 2_000)
  let generation: number | undefined = boundGeneration
  const pathFor = (prefix: string, path: string) => generation !== undefined && prefix === workspace ? join(root, path) : undefined
  const calls: ProjectedBashCall[] = []
  const observedOwners: string[] = []
  const providers = () => createProjectedDshProviders({
    workspace, root, sessionId, supervisor, pathFor, generation: () => generation,
    create: (call, projection, id, output) => {
      calls.push(call)
      const seed = projection.files.map((file, index) => ({
        path: file.key.slice(workspace.length + 1), body: file.body, device: 1n, inode: BigInt(index + 1), ctimeNs: 1n,
      }))
      const after = new Map(seed.map(file => [file.path, file]))
      const change = (path: string, content: string) => {
        if (call.mode !== 'workspace-write') throw new Error('fixture denies writes')
        const inode = after.get(path)?.inode ?? BigInt(after.size + 1)
        after.set(path, { path, body: encode(content), device: 1n, inode, ctimeNs: 2n })
      }
      return {
        prepare: async () => seed,
        execute: async signal => {
          expect((await store.activeExecution())?.executionId).toBe(id)
          observedOwners.push(id)
          expect(call.argv.slice(0, 2)).toEqual(['/bin/bash', '-c'])
          switch (call.argv[2]) {
            case 'cat sample.txt': output('stdout', after.get('sample.txt')?.body ?? encode('missing')); break
            case 'fixture change': change('sample.txt', 'keep\nfrom-bash\n'); break
            case 'fixture create': change('generated.txt', 'created\n'); break
            case 'fixture cancel':
              await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
              signal.throwIfAborted()
              break
            case 'fixture stream': {
              const chunks: Buffer[] = []
              if (call.input) for await (const chunk of call.input) chunks.push(Buffer.from(chunk))
              output('stdout', Buffer.concat(chunks))
              output('stderr', encode('stream-diagnostic'))
              return { exitCode: 0, signal: null }
            }
            case 'fixture stdio':
              output('stdout', encode(call.stdin ?? ''))
              output('stderr', encode('diagnostic'))
              return { exitCode: 7, signal: null }
            default: throw new Error('unexpected projected command')
          }
          return { exitCode: 0, signal: null }
        },
        stopAndConfirm: async () => true,
        capture: async () => [...after.values()],
        dispose: async () => {},
      }
    },
  })
  return { store, pathFor, calls, observedOwners, providers, setGeneration: (value?: number) => { generation = value } }
}

it('routes adjacent native DSH tools through the projected supervisor and its workspace guard', async () => {
  const { store, pathFor, calls, observedOwners, providers, setGeneration } = await fixture()
  const { ProjectedSandboxProvider, ProjectedSubprocessRuntime } = providers()
  const home = await mkdtemp(join(tmpdir(), 'dsh-projected-tools-'))
  const ctx = new Context()
  try {
    await ctx.plugin(ctx => {
      ctx.provide('objectStore', store)
      ctx.provide('workspaceExecution', { pathFor })
    })
    await ctx.plugin(DshOssFileSystem, { workspacePrefix: workspace, executionRoot: root, defaultSandboxMode: 'workspace-write' })
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, systemPrompt: { includeRuntimeContext: false } })
    await ctx.plugin(ProjectedSandboxProvider)
    await ctx.plugin(ProjectedSubprocessRuntime)
    await ctx.plugin(BashEnv, { dshHome: home })
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: root })
    await ctx.plugin(SandboxBashExecutor, { cwd: root, timeoutMs: 4_000 })
    await ctx.plugin(FsPolicy)
    await ctx.plugin(ToolFs, { applyPatch: false, readImage: false })
    await ctx.plugin(ToolBash, { enableRunInBackground: false, promoteOnTimeout: false })
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(sessionId, {}, { cwd: root })
    let count = 0
    const call = (name: string, args: unknown) => executeModelToolFixture(ctx, {
      name, arguments: args, agent, signal: new AbortController().signal,
      callId: brandString<ToolCallId>(`projected-${++count}`),
    })
    const bash = (command: string) => call('bash', { command, description: 'Run projected fixture' })
    const tools = ctx.tools.getAll(agent).map(definition => projectToolSchema(definition, true)).sort((a, b) => a.name.localeCompare(b.name, 'en'))
    await expect(`${JSON.stringify(tools, null, 2)}\n`).toMatchFileSnapshot('./seamfold-p0-tool-schemas.json')

    expect((await call('write', { file_path: 'sample.txt', content: 'keep\ninitial\n' })).isError).toBe(false)
    expect((await bash('cat sample.txt')).value).toMatchObject({ exitCode: 0, stdout: expect.objectContaining({ text: expect.stringContaining('initial') }) })
    expect((await call('read', { file_path: 'sample.txt' })).isError).toBe(false)
    expect((await call('edit', { file_path: 'sample.txt', old_string: 'initial', new_string: 'edited' })).isError).toBe(false)
    expect((await bash('cat sample.txt')).value).toMatchObject({ exitCode: 0, stdout: expect.objectContaining({ text: expect.stringContaining('edited') }) })
    expect((await bash('fixture create')).isError).toBe(false)
    expect(JSON.stringify((await call('read', { file_path: 'generated.txt' })).content)).toContain('created')
    expect((await call('read', { file_path: 'sample.txt' })).isError).toBe(false)
    expect((await bash('fixture change')).isError).toBe(false)
    const stale = await call('edit', { file_path: 'sample.txt', old_string: 'keep', new_string: 'stale' })
    expect(stale.error).toMatchObject({ info: { code: 'FS_STALE_VERSION' } })
    expect(decode((await store.get(sample))?.body)).toBe('keep\nfrom-bash\n')
    expect(calls.every(call => call.cwd === root && call.generation === 1 && call.mode === 'workspace-write')).toBe(true)
    expect(observedOwners).toHaveLength(4)
    expect(new Set(observedOwners).size).toBe(4)

    const nested = `${root}/nested`
    const file = `${workspace}/nested/present.txt`
    await store.put(file, encode('synthetic'))
    await ctx.workingDirectory.set(agent, nested)
    await store.delete(file)
    setGeneration(undefined)
    const spawn = vi.spyOn(ctx.subprocess, 'spawn')
    const denied = await bash('fixture change')
    expect(denied).toMatchObject({ isError: true, error: { info: { code: 'FS_PERMISSION_DENIED' } } })
    expect(spawn).not.toHaveBeenCalled()
    expect(observedOwners).toHaveLength(4)
  } finally {
    await ctx.fiber.dispose()
    await rm(home, { recursive: true })
  }
})

it('consumes records once, validates scope and exposes a synchronous subprocess handle', async () => {
  const { providers, calls, setGeneration } = await fixture()
  const ctx = new Context()
  const other = new Context()
  const pair = providers()
  try {
    await ctx.plugin(pair.ProjectedSandboxProvider)
    await ctx.plugin(pair.ProjectedSubprocessRuntime)
    await other.plugin(providers().ProjectedSubprocessRuntime)
    const spec = (argv: readonly string[]): SubprocessSpawnSpec => ({
      argv, cwd: root, graceMs: 100, env: { LISTEN: 'explicit', dsh_private: 'secret', ApiToken: 'secret' },
      stdio: { stdin: { data: 'input' }, stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
    })
    const prepare = () => ctx.sandbox.confine(['bash', '-c', 'fixture stdio'], policy)
    await expect(ctx.sandbox.confine(['bash', '-c', 'fixture stdio'], { ...policy, additionalWritableRoots: ['/elsewhere'] })).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })
    const wrapped = await prepare()
    expect(wrapped.argv).toHaveLength(2)
    expect(wrapped.argv).not.toContain('fixture stdio')
    expect(() => other.subprocess.spawn(spec(wrapped.argv))).toThrow(/confinement record/)
    expect(() => ctx.subprocess.spawn(spec(['bash', '-c', 'fixture stdio']))).toThrow(/confinement record/)
    const handle = ctx.subprocess.spawn(spec(wrapped.argv))
    expect(handle).toHaveProperty('done', expect.any(Promise))
    expect(() => ctx.subprocess.spawn(spec(wrapped.argv))).toThrow(/confinement record/)
    expect(await handle.waitForExit()).toBe(true)
    expect(await handle.done).toEqual({ exitCode: 7, signal: null })
    expect(handle.collected.stdout?.readFrom(0).text).toBe('input')
    expect(handle.collected.stderr?.readFrom(0).text).toBe('diagnostic')
    expect(calls[0]?.env).toEqual({ LISTEN: 'explicit' })

    const piped = await ctx.sandbox.confine(['bash', '-c', 'fixture stream'], policy)
    const raw = ctx.subprocess.spawn({
      argv: piped.argv, cwd: root, graceMs: 100,
      env: {}, stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    raw.stdout?.on('data', chunk => stdout.push(Buffer.from(chunk)))
    raw.stderr?.on('data', chunk => stderr.push(Buffer.from(chunk)))
    raw.stdin?.end('duplex-input')
    expect(await raw.done).toEqual({ exitCode: 0, signal: null })
    expect(Buffer.concat(stdout).toString()).toBe('duplex-input')
    expect(Buffer.concat(stderr).toString()).toBe('stream-diagnostic')
    expect(await raw.waitForExit()).toBe(true)
    const wrongPath = await prepare()
    expect(() => ctx.subprocess.spawn({ ...spec(wrongPath.argv), cwd: '/workspace-other' })).toThrow(/confinement record/)
    const stale = await prepare()
    setGeneration(2)
    expect(() => ctx.subprocess.spawn(spec(stale.argv))).toThrow(/confinement record/)
    expect(calls).toHaveLength(2)
  } finally {
    await Promise.all([ctx.fiber.dispose(), other.fiber.dispose()])
  }
})

it('starts cancellation on the managed handle and confirms quiescence separately', async () => {
  const { providers, store, observedOwners } = await fixture()
  const ctx = new Context()
  const pair = providers()
  try {
    await ctx.plugin(pair.ProjectedSandboxProvider)
    await ctx.plugin(pair.ProjectedSubprocessRuntime)
    const confined = await ctx.sandbox.confine(['bash', '-c', 'fixture cancel'], { ...policy, mode: 'read-only' })
    const handle = ctx.subprocess.spawn({
      argv: confined.argv, cwd: root, graceMs: 100,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
    })
    await vi.waitFor(() => expect(observedOwners).toHaveLength(1))
    const waiting = new AbortController()
    const observation = handle.waitForExit(waiting.signal)
    waiting.abort()
    expect(await observation).toBe(false)
    handle.terminate()
    await expect(handle.done).rejects.toThrow('projected command terminated')
    expect(await handle.waitForExit()).toBe(true)
    expect(await store.activeExecution()).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
  }
})
