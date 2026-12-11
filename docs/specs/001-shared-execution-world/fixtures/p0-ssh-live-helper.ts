import { readFile } from 'node:fs/promises'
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
const store = new OssWorkspaceStore(new P0HttpWorkspaceObjects(configuration.endpoint, configuration.token), configuration.workspace)
const supervisor = new WorkspaceExecutionSupervisor(store, 30_000)

await withDockerDesktopProbe(configuration.observer, { image: configuration.image, imageId: configuration.imageId }, async ({ create }) => {
  const createServices = async () => {
    if (process.env.SEAMFOLD_P0_TRACE) process.stderr.write('p0-ssh helper services factory\n')
    const ctx = new Context()
    const fibers = [await ctx.plugin(SessionProjectionRegistry)]
    fibers.push(await ctx.plugin(ctx => {
      ctx.provide('objectStore', store)
      ctx.provide('workspaceExecution', {
        pathFor: (workspace, relativePath) => workspace === configuration.workspace
          ? `/workspace${relativePath ? `/${relativePath}` : ''}` : undefined,
      })
    }))
    fibers.push(await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: '/workspace' }))
    fibers.push(await ctx.plugin(DshOssFileSystem, {
      workspacePrefix: configuration.workspace, executionRoot: '/workspace', defaultSandboxMode: 'workspace-write',
    }))
    const pair = createProjectedDshProviders({
      workspace: configuration.workspace, root: '/workspace', sessionId: undefined, supervisor,
      pathFor: (workspace, relativePath) => workspace === configuration.workspace
        ? `/workspace${relativePath ? `/${relativePath}` : ''}` : undefined,
      generation: () => configuration.generation,
      create: (call, projection, executionId, output) => {
        if (process.env.SEAMFOLD_P0_TRACE) process.stderr.write(`p0-ssh driver allocated ${call.argv[2]}\n`)
        return create(`ssh-${executionId.slice(0, 8)}`, call, projection, { output })
      },
    })
    fibers.push(await ctx.plugin(pair.ProjectedSandboxProvider))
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
