import { appendFile, readFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import DshOssFileSystem from './oss-fs/src/dsh-filesystem.ts'
import { OssWorkspaceStore } from './oss-fs/src/oss-workspace-store.ts'
import { createProjectedDshProviders } from './oss-fs/src/dsh-projected-execution.ts'
import { WorkspaceExecutionSupervisor } from './oss-fs/src/workspace-execution-supervisor.ts'
import { P0HttpWorkspaceObjects } from './p0-ssh-workspace-objects.mjs'
import { runSshHelper } from '../../src/helper.ts'

const configuration = JSON.parse(await readFile(process.env.SEAMFOLD_P0_HELPER_CONFIG, 'utf8'))
const { withDockerDesktopProbe } = await import(pathToFileURL(configuration.driver).href)
const workspaceRoot = configuration.workspaceRoot
const store = new OssWorkspaceStore(new P0HttpWorkspaceObjects(configuration.endpoint, configuration.token), configuration.workspace)
const supervisor = new WorkspaceExecutionSupervisor(store, 30_000)
const trace = (...items: unknown[]) => configuration.traceFile && appendFile(configuration.traceFile, `${items.map(String).join(' ')}\n`, { mode: 0o600 }).catch(() => undefined)

await withDockerDesktopProbe(configuration.observer, { image: configuration.image, imageId: configuration.imageId, workspaceRoot }, async ({ create }) => {
  const createServices = async () => {
    await trace('services-factory')
    const ctx = new Context()
    const fibers = [await ctx.plugin(SessionProjectionRegistry)]
    fibers.push(await ctx.plugin(ctx => {
      ctx.provide('objectStore', store)
      ctx.provide('workspaceExecution', {
        pathFor: (workspace, relativePath) => workspace === configuration.workspace
          ? `${workspaceRoot}${relativePath ? `/${relativePath}` : ''}` : undefined,
      })
    }))
    fibers.push(await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot }))
    fibers.push(await ctx.plugin(DshOssFileSystem, {
      workspacePrefix: configuration.workspace, executionRoot: workspaceRoot, defaultSandboxMode: 'workspace-write',
    }))
    const pair = createProjectedDshProviders({
      workspace: configuration.workspace, root: workspaceRoot, sessionId: undefined, supervisor,
      pathFor: (workspace, relativePath) => workspace === configuration.workspace
        ? `${workspaceRoot}${relativePath ? `/${relativePath}` : ''}` : undefined,
      generation: () => configuration.generation,
      create: (call, projection, executionId, output) => {
        void trace(call.mode, call.generation)
        const marker = configuration.disconnectMarker
        const runningMarker = marker && call.argv[2] === marker.command
          ? { text: marker.text, observed: () => trace('disconnect-running', executionId) }
          : undefined
        const driver = create(`ssh-${executionId.slice(0, 8)}`, call, projection, { output, runningMarker })
        void trace('driver-made', call.cwd, call.stdin === undefined ? 'no-stdin' : `stdin-${call.stdin.length}`)
        return {
          ...driver,
          prepare: async signal => { await trace('prepare', call.mode); return driver.prepare(signal) },
          execute: async signal => { await trace('execute', call.mode, call.cwd, JSON.stringify(call.argv)); return driver.execute(signal) },
          stopAndConfirm: async signal => {
            await trace('stop')
            try {
              const confirmed = await driver.stopAndConfirm(signal)
              if (confirmed && runningMarker) await trace('disconnect-stopped', executionId)
              return confirmed
            } catch (error) {
              await trace('stop-error', error?.stack ?? String(error))
              throw error
            }
          },
          capture: async signal => { await trace('capture'); try { return await driver.capture(signal) } catch (error) { await trace('capture-error', error?.stack ?? String(error)); throw error } },
          dispose: async signal => {
            await trace('dispose')
            try {
              await driver.dispose(signal)
              if (runningMarker) await trace('disconnect-disposed', executionId)
            } catch (error) {
              await trace('dispose-error', error?.stack ?? String(error))
              throw error
            }
          },
        }
      },
    })
    class TracedProjectedSandboxProvider extends pair.ProjectedSandboxProvider {
      override async confine(argv: readonly string[], policy: import('@deepseek-ai/dsh-sandbox').SandboxPolicy, signal?: AbortSignal) {
        await trace('confine', policy.mode, policy.workspaceRoot, policy.sessionId, JSON.stringify(argv))
        try { return await super.confine(argv, policy, signal) }
        catch (error) { await trace('confine-error', String(error)); throw error }
      }
    }
    fibers.push(await ctx.plugin(TracedProjectedSandboxProvider))
    fibers.push(await ctx.plugin(pair.ProjectedSubprocessRuntime))
    return { ctx, close: async () => { for (const fiber of fibers.reverse()) await fiber.dispose() } }
  }

  const abort = new AbortController()
  const stop = () => abort.abort(new Error('SSH helper received shutdown'))
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, stop)
  try {
    await runSshHelper({
      input: process.stdin, output: process.stdout, entryPath: fileURLToPath(import.meta.url),
      kind: 'node-script', signal: abort.signal,
    }, createServices)
  } finally {
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.off(signal, stop)
  }
})
