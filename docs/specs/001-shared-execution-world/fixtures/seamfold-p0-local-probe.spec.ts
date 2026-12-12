import { mkdtemp, mkdir, realpath, rm, rmdir, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { FsError, type FsTarget } from '@deepseek-ai/dsh-fs'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import LocalSandboxProvider from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SandboxBashExecutor from '@deepseek-ai/dsh-bash-sandbox'
import { projectToolSchema } from '@deepseek-ai/dsh-tools'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as BashEnv from '@deepseek-ai/dsh-shell-env'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import * as FsPolicy from '@deepseek-ai/dsh-fs-observation-policy'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'

it('carries an observed version across native bash and reports an unmappable recovery directory before spawn', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-p0-native-')))
  const ctx = new Context()
  let denyMapping = false
  const attempted: string[] = []
  class ProbeFileSystem extends LocalFileSystem {
    override processPath(target: FsTarget) {
      if (denyMapping && target.targetKey === root) {
        attempted.push(target.targetKey)
        throw new FsError('probe execution mapping unavailable', 'FS_PERMISSION_DENIED')
      }
      return super.processPath(target)
    }
  }
  try {
    await ctx.plugin(ProbeFileSystem, { cwd: root })
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, systemPrompt: { includeRuntimeContext: false } })
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(BashEnv, { dshHome: root })
    await ctx.plugin(LocalBashExecutor, { timeoutMs: 4000 })
    await ctx.plugin(FsPolicy)
    await ctx.plugin(ToolFs)
    await ctx.plugin(ToolBash)
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(brandString<SessionId>('seamfold-p0-native-probe'), {}, { cwd: root })
    let count = 0
    const call = (name: string, args: unknown) => executeModelToolFixture(ctx, {
      name, arguments: args, agent, callId: brandString<ToolCallId>(`probe-${++count}`), signal: new AbortController().signal,
    })
    await writeFile(join(root, 'observed.txt'), 'keep\nbefore\n')
    expect((await call('read', { file_path: 'observed.txt' })).isError).toBe(false)
    const change = await call('bash', { command: "printf 'keep\\nafter\\n' > observed.txt", description: 'Update synthetic fixture' })
    expect(change.isError).toBe(false)
    expect(change.value).toMatchObject({ exitCode: 0 })
    const stale = await call('edit', { file_path: 'observed.txt', old_string: 'keep', new_string: 'replaced' })
    expect(stale.error).toMatchObject({ info: { code: 'FS_STALE_VERSION' } })
    expect(await readFile(join(root, 'observed.txt'), 'utf8')).toBe('keep\nafter\n')

    const nested = join(root, 'nested')
    await mkdir(nested)
    await ctx.workingDirectory.set(agent, nested)
    await rmdir(nested)
    const fallback = await ctx.fs.resolve(root)
    expect(await ctx.fs.stat(fallback)).toMatchObject({ type: 'directory' })
    denyMapping = true
    const spawn = vi.spyOn(ctx.subprocess, 'spawn')
    const result = await call('bash', { command: 'printf should-not-run > marker', description: 'Exercise unavailable workspace mapping' })
    expect(result).toMatchObject({ isError: true, error: { info: { code: 'FS_PERMISSION_DENIED' } } })
    expect(attempted).toEqual([root])
    expect(spawn).not.toHaveBeenCalled()
    expect(ctx.workingDirectory.get(agent.session)).toBe(nested)
    await expect(readFile(join(root, 'marker'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true })
  }
})

it('captures the upstream tool schemas for the P0 foreground, workspace-write profile', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-p0-schema-')))
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeRuntimeContext: false } })
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: root })
    await ctx.plugin(SandboxedFileSystem, { cwd: root })
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalSandboxProvider)
    await ctx.plugin(BashEnv, { dshHome: root })
    await ctx.plugin(SandboxBashExecutor, { timeoutMs: 4000 })
    await ctx.plugin(FsPolicy)
    await ctx.plugin(ToolFs, { readImage: false, applyPatch: false })
    await ctx.plugin(ToolBash, { enableRunInBackground: false, promoteOnTimeout: false })

    await ctx.plugin(WorkingDirectory, { defaultDirectory: root })
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(brandString<SessionId>('seamfold-schema-probe'), {}, { cwd: root })
    const tools = ctx.tools.getAll(agent)
      .map(definition => projectToolSchema(definition, true))
      .sort((left, right) => left.name.localeCompare(right.name, 'en'))
    expect(tools.map(tool => tool.name)).toEqual(['bash', 'edit', 'read', 'write'])
    for (const tool of tools) {
      if (tool.name !== 'read') {
        expect(tool.parameters).toHaveProperty('properties.sandbox_permissions', expect.any(Object))
      }
      expect(tool.parameters).not.toHaveProperty('properties.tenant_id')
      expect(tool.parameters).not.toHaveProperty('properties.tenantId')
      expect(tool.parameters).not.toHaveProperty('properties.run_in_background')
    }
    await expect(`${JSON.stringify(tools, null, 2)}\n`).toMatchFileSnapshot('./seamfold-p0-tool-schemas.json')
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true })
  }
})
