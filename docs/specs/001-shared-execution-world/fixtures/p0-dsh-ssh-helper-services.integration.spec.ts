import { PassThrough } from 'node:stream'
import { createConnection, type Socket } from 'node:net'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import SshSandboxProvider from '@deepseek-ai/dsh-sandbox-ssh'
import SshSubprocessRuntime from '@deepseek-ai/dsh-subprocess-ssh'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as FsPolicy from '@deepseek-ai/dsh-fs-observation-policy'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import * as BashEnv from '@deepseek-ai/dsh-shell-env'
import SandboxBashExecutor from '@deepseek-ai/dsh-bash-sandbox'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { SshRpcPeer } from '../../src/protocol.ts'
import { authenticateStream } from '../../src/stream-security.ts'
import { helloSchema, type SshStreamEndpoint } from '../../src/schemas.ts'
import { runSshHelper, type HelperServices } from '../../src/helper.ts'
import DshOssFileSystem from '../../../../providers/oss-fs/src/dsh-filesystem.ts'
import { createProjectedDshProviders } from '../../../../providers/oss-fs/src/dsh-projected-execution.ts'
import { OssWorkspaceStore } from '../../../../providers/oss-fs/src/oss-workspace-store.ts'
import { WorkspaceExecutionSupervisor } from '../../../../providers/oss-fs/src/workspace-execution-supervisor.ts'
import { MemoryObjects } from '../../../../providers/oss-fs/tests/memory-objects.ts'

async function helperHarness(workspace: string, servicesFactory: () => Promise<HelperServices>) {
  const request = new PassThrough()
  const response = new PassThrough()
  const controller = new AbortController()
  const serving = runSshHelper({
    input: request, output: response, entryPath: process.execPath, kind: 'node-script', signal: controller.signal,
  }, servicesFactory)
  void serving.catch(() => {})
  const client = new SshRpcPeer(response, request, 64 * 1024 * 1024, 128)
  const sockets = new Set<Socket>()
  const facts = await client.request('hello', { protocol: 3, workspace, leaseMs: 30_000 }, helloSchema)
  return {
    ready: Promise.resolve(facts),
    request: <T>(method: string, params: unknown, schema: z.ZodType<T>, signal?: AbortSignal) => client.request(method, params, schema, signal),
    connectStream: async (endpoint: SshStreamEndpoint, signal?: AbortSignal) => {
      const raw = createConnection({ path: endpoint.path, allowHalfOpen: true, ...(signal ? { signal } : {}) })
      sockets.add(raw)
      raw.once('close', () => sockets.delete(raw))
      await once(raw, 'connect')
      const secured = await authenticateStream(raw, endpoint.capability, 5_000)
      sockets.add(secured)
      secured.on('error', () => {})
      secured.once('close', () => sockets.delete(secured))
      return secured
    },
    dispose: async () => {
      try { await client.request('close', {}, z.null(), AbortSignal.timeout(2_000)) } catch {}
      client.close()
      for (const socket of [...sockets].reverse()) socket.destroy()
      controller.abort(new Error('test SSH session closed'))
      await serving.catch(() => undefined)
    },
  }
}

it.skipIf(process.platform === 'win32')('routes native DSH Bash across the POSIX SSH helper seams into the projected execution provider', async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'seamfold-p0-ssh-native-'))
  const dshHome = await mkdtemp(join(tmpdir(), 'seamfold-p0-ssh-home-'))
  const workspace = 'synthetic/p0-ssh-native'
  const sessionId = brandString<SessionId>('p0-ssh-native')
  const store = new OssWorkspaceStore(new MemoryObjects(), workspace)
  const generation = await store.advanceGeneration(0)
  const supervisor = new WorkspaceExecutionSupervisor(store, 4_000)
  const commandLog: string[] = []
  let helper: Awaited<ReturnType<typeof helperHarness>> | undefined

  const servicesFactory = async (): Promise<HelperServices> => {
    const ctx = new Context()
    const fibers = [await ctx.plugin(SessionProjectionRegistry)]
    fibers.push(await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot }))
    fibers.push(await ctx.plugin(SandboxedFileSystem, { cwd: workspaceRoot }))
    const pair = createProjectedDshProviders({
      workspace, root: workspaceRoot, sessionId: undefined, supervisor,
      pathFor: (prefix, relative) => prefix === workspace ? join(workspaceRoot, relative) : undefined,
      generation: () => generation,
      create: (call, projection, executionId, emit) => {
        const initial = new Map(projection.files.map(file => [file.key.slice(workspace.length + 1), new Uint8Array(file.body)]))
        return {
          prepare: async () => projection.files.map((file, index) => ({
            path: file.key.slice(workspace.length + 1), body: file.body, device: 1n, inode: BigInt(index + 1), ctimeNs: 1n,
          })),
          execute: async () => {
            commandLog.push(call.argv[2]!)
            expect(await store.activeExecution()).toEqual({ generation, executionId })
            if (call.argv[2] === 'cat sample.txt') {
              const body = initial.get('sample.txt')
              if (body) emit('stdout', body)
            } else if (call.argv[2] === 'fixture change') {
              initial.set('sample.txt', new TextEncoder().encode('updated'))
            } else if (call.argv[2] === 'fixture create') {
              initial.set('generated.txt', new TextEncoder().encode('created'))
            } else throw new Error(`unexpected SSH command ${call.argv[2]}`)
            return { exitCode: 0, signal: null }
          },
          stopAndConfirm: async () => true,
          capture: async () => [...initial].map(([path, body], index) => ({
            path, body, device: 1n, inode: BigInt(index + 1), ctimeNs: call.argv[2] === 'fixture change' ? 2n : 1n,
          })),
          dispose: async () => {},
        }
      },
    })
    fibers.push(await ctx.plugin(pair.ProjectedSandboxProvider))
    fibers.push(await ctx.plugin(pair.ProjectedSubprocessRuntime))
    return { ctx, close: async () => { for (const fiber of fibers.reverse()) await fiber.dispose() } }
  }

  const client = new Context()
  try {
    await store.put(`${workspace}/sample.txt`, new TextEncoder().encode('initial'))
    helper = await helperHarness(workspaceRoot, servicesFactory)
    await client.plugin(ctx => ctx.provide('ssh', helper))
    await client.plugin(ctx => {
      ctx.provide('objectStore', store)
      ctx.provide('workspaceExecution', {
        pathFor: (prefix: string, relative: string) => prefix === workspace ? join(workspaceRoot, relative) : undefined,
      })
    })
    await client.plugin(DshOssFileSystem, { workspacePrefix: workspace, executionRoot: workspaceRoot })
    await mountAgentLoopTestDependencies(client, { workingDirectory: true, systemPrompt: { includeRuntimeContext: false } })
    await client.plugin(SshSandboxProvider)
    await client.plugin(SshSubprocessRuntime)
    await client.plugin(BashEnv, { dshHome })
    await client.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot })
    await client.plugin(SandboxBashExecutor, { cwd: workspaceRoot, timeoutMs: 6_000 })
    await client.plugin(FsPolicy)
    await client.plugin(ToolFs, { applyPatch: false, readImage: false })
    await client.plugin(ToolBash, { enableRunInBackground: false, promoteOnTimeout: false })
    const harness = await mountAgentLoopTestHarness(client)
    const agent = await harness.create(sessionId, {}, { cwd: workspaceRoot })
    let id = 0
    const call = (name: string, args: unknown) => executeModelToolFixture(client, {
      name, arguments: args, agent, callId: brandString<ToolCallId>(`ssh-p0-${++id}`),
      signal: new AbortController().signal,
    })
    expect((await call('read', { file_path: 'sample.txt' })).isError).toBe(false)
    expect((await call('bash', { command: 'cat sample.txt', description: 'Read via POSIX SSH' })).value)
      .toMatchObject({ exitCode: 0, stdout: { text: 'initial' } })
    expect((await call('bash', { command: 'fixture change', description: 'Write via POSIX SSH' })).isError).toBe(false)
    expect((await call('edit', { file_path: 'sample.txt', old_string: 'initial', new_string: 'stale' })).error)
      .toMatchObject({ info: { code: 'FS_STALE_VERSION' } })
    expect(new TextDecoder().decode((await store.get(`${workspace}/sample.txt`))?.body)).toBe('updated')
    expect((await call('bash', { command: 'fixture create', description: 'Create via POSIX SSH' })).isError).toBe(false)
    expect(JSON.stringify((await call('read', { file_path: 'generated.txt' })).content)).toContain('created')
    expect(commandLog).toEqual(['cat sample.txt', 'fixture change', 'fixture create'])
    expect(await store.activeExecution()).toBeUndefined()
  } finally {
    await client.fiber.dispose()
    await helper?.dispose()
    await rm(workspaceRoot, { recursive: true, force: true })
    await rm(dshHome, { recursive: true, force: true })
  }
})
