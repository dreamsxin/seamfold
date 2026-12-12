import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as FsPolicy from '@deepseek-ai/dsh-fs-observation-policy'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import { expect, it } from 'vitest'
import DshOssFileSystem from '../src/dsh-filesystem.ts'
import { OssWorkspaceStore } from '../src/oss-workspace-store.ts'
import { MemoryObjects } from './memory-objects.ts'

it('runs native write, read and edit with a workspace binding and a real DSH observation guard', async () => {
  const root = await mkdtemp(join(tmpdir(), 'seamfold-dsh-fs-'))
  const prefix = 'test-tenant/test-workspace'
  const ctx = new Context()
  const store = new OssWorkspaceStore(new MemoryObjects(), prefix)
  let active = true
  try {
    expect((await stat(root)).isDirectory()).toBe(true)
    await ctx.plugin(ctx => {
      ctx.provide('objectStore', store)
      ctx.provide('workspaceExecution', {
        pathFor: (workspace, relativePath) => active && workspace === prefix ? join(root, relativePath) : undefined,
      })
    })
    await ctx.plugin(DshOssFileSystem, { workspacePrefix: prefix, executionRoot: root, defaultSandboxMode: 'workspace-write' })
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, systemPrompt: { includeRuntimeContext: false } })
    await ctx.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot: root })
    await ctx.plugin(FsPolicy)
    await ctx.plugin(ToolFs, { applyPatch: false, readImage: false })
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(brandString<SessionId>('seamfold-oss-filesystem'), {}, { cwd: root })
    let counter = 0
    const call = (name: string, args: unknown) => executeModelToolFixture(ctx, {
      name, arguments: args, agent, signal: new AbortController().signal,
      callId: brandString<ToolCallId>(`file-${++counter}`),
    })
    const file = `${prefix}/alpha.txt`
    const created = await call('write', { file_path: 'alpha.txt', content: 'keep\nbefore\n' })
    expect(created.error).toBeUndefined()
    const read = await call('read', { file_path: join(root, 'alpha.txt') })
    expect(read.error).toBeUndefined()
    expect(JSON.stringify(read.content)).toContain('before')
    const initial = await store.get(file)
    expect(initial).toBeDefined()
    await store.put(file, new TextEncoder().encode('keep\nafter\n'), { expectedVersion: initial!.version })
    const stale = await call('edit', { file_path: 'alpha.txt', old_string: 'keep', new_string: 'lost' })
    expect(stale.error).toMatchObject({ info: { code: 'FS_STALE_VERSION' } })
    expect(new TextDecoder().decode((await store.get(file))?.body)).toBe('keep\nafter\n')
    const updated = await call('read', { file_path: 'alpha.txt' })
    expect(updated.error).toBeUndefined()
    const edited = await call('edit', { file_path: 'alpha.txt', old_string: 'keep', new_string: 'updated' })
    expect(edited.error).toBeUndefined()
    expect(new TextDecoder().decode((await store.get(file))?.body)).toBe('updated\nafter\n')
    active = false
    const denied = await call('write', { file_path: 'unmapped.txt', content: 'absent' })
    expect(denied.error).toMatchObject({ info: { code: 'FS_PERMISSION_DENIED' } })
    expect(await store.get(`${prefix}/unmapped.txt`)).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true })
  }
})
