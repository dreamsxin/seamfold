import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile, chmod, mkdir, stat as statFile } from 'node:fs/promises'
import { createServer, createConnection } from 'node:net'
import { homedir, tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { ChildProcess, spawn, spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { SshConnection } from '@deepseek-ai/dsh-ssh'
import SshSandboxProvider from '@deepseek-ai/dsh-sandbox-ssh'
import SshSubprocessRuntime from '@deepseek-ai/dsh-subprocess-ssh'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as FsPolicy from '@deepseek-ai/dsh-fs-observation-policy'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import * as BashEnv from '@deepseek-ai/dsh-shell-env'
import SandboxBashExecutor from '@deepseek-ai/dsh-bash-sandbox'
import SandboxPolicy, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { expect, it, vi } from 'vitest'
import { projectToolSchema } from '@deepseek-ai/dsh-tools'
import { DshOssFileSystem } from './oss-fs/src/dsh-filesystem.ts'
import { OssWorkspaceStore } from './oss-fs/src/oss-workspace-store.ts'
import { P0HttpWorkspaceObjects, startP0WorkspaceObjectsServer } from './p0-ssh-workspace-objects.mjs'
import { liveOssRequested, openNativeLiveOss } from './p0-native-live-oss.mjs'
import { createNativeEvidence } from './p0-native-evidence.mjs'

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing local integration prerequisite ${name}`)
  return value
}

async function execute(binary: string, args: string[], timeoutMs = 10_000): Promise<void> {
  const child = spawn(binary, args, { stdio: 'ignore', windowsHide: true })
  const closed = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`${binary} exited ${code}`)))
  })
  await Promise.race([closed, delay(timeoutMs).then(() => { child.kill('SIGKILL'); throw new Error(`${binary} timed out`) })])
}

async function freeLoopbackPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  await new Promise<void>(resolve => server.close(() => resolve()))
  return address.port
}

async function waitForLoopback(port: number, sshdProcess: ReturnType<typeof spawn>, logs: () => string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (sshdProcess.exitCode !== null) throw new Error(`isolated sshd exited ${sshdProcess.exitCode}: ${logs()}`)
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = createConnection({ host: '127.0.0.1', port })
        socket.once('connect', () => { socket.destroy(); resolve() })
        socket.once('error', reject)
      })
      return
    } catch { await delay(100) }
  }
  throw new Error(`isolated OpenSSH server did not become ready: ${logs()}`)
}

it.skipIf(process.platform === 'win32')('runs native DSH tools through loopback OpenSSH, injected helper and real gVisor execution Pods', async () => {
  const sshd = required('SEAMFOLD_P0_SSHD')
  const sshdRoot = required('SEAMFOLD_P0_SSHD_ROOT')
  const sshdLibrary = required('SEAMFOLD_P0_SSHD_LIBRARY')
  const node = required('SEAMFOLD_P0_NODE')
  const tsxLoader = required('SEAMFOLD_P0_TSX_LOADER')
  const observer = required('SEAMFOLD_P0_OBSERVER_WIN')
  const imageId = required('SEAMFOLD_P0_BASH_IMAGE_ID')
  const repo = required('SEAMFOLD_REPO')
  const fixture = dirname(fileURLToPath(import.meta.url))
  const helper = join(fixture, 'p0-ssh-live-helper.ts')
  const live = liveOssRequested ? await openNativeLiveOss('b') : undefined
  const workspace = live?.workspace ?? 'synthetic/p0-openssh'
  const sessionId = brandString<SessionId>('p0-openssh-native')
  const scratch = await mkdtemp(join(tmpdir(), 'seamfold-p0-sshd-live-'))
  const workspaceRoot = join(scratch, 'workspace')
  const evidence = createNativeEvidence({
    candidate: 'B', backend: live ? 'alibaba-oss' : 'loopback-memory', workspace, sessionId,
    imageId, root: workspaceRoot, filesystem: 'DshOssFileSystem',
    subprocess: 'SshSubprocessRuntime → ProjectedSubprocessRuntime',
  })
  const objectServer = await startP0WorkspaceObjectsServer({ workspace, backend: live?.client(), isAppendConflict: live?.isAppendConflict })
  let active = true
  const sshDirectory = join(homedir(), '.ssh')
  const sshConfig = join(sshDirectory, 'config')
  const originalSshConfig = await readFile(sshConfig).catch(() => undefined)
  const originalSshConfigMode = await statFile(sshConfig).then(value => value.mode & 0o777).catch(() => undefined)
  const knownHosts = join(sshDirectory, 'known_hosts')
  const originalKnownHosts = await readFile(knownHosts).catch(() => undefined)
  const originalKnownHostsMode = await statFile(knownHosts).then(value => value.mode & 0o777).catch(() => undefined)
  const sshdConfig = join(scratch, 'sshd_config')
  const passwdOverlay = join(scratch, 'passwd')
  const groupOverlay = join(scratch, 'group')
  const runtimeDir = join(scratch, 'runtime')
  const sshdPid = join(scratch, 'sshd.pid')
  const hostKey = join(scratch, 'host_ed25519')
  const clientKey = join(scratch, 'client_ed25519')
  const authorized = join(scratch, 'authorized_keys')
  const nodeConfig = join(scratch, 'helper-config.json')
  const helperModes = join(scratch, 'helper-modes.log')
  const nodeWrapper = join(scratch, 'node-wrapper')
  const helperLog = join(scratch, 'helper.log')
  const port = await freeLoopbackPort()
  const username = userInfo().username
  let sshdProcess: ReturnType<typeof spawn> | undefined
  const sshdOutput: Buffer[] = []
  let client: Context | undefined
  let dshHome: string | undefined

  try {
    await mkdir(workspaceRoot, { mode: 0o700 })
    const host = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey], { encoding: 'utf8' })
    if (host.status !== 0) throw new Error(`sshd host key generation failed: ${host.stderr}`)
    const identity = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', clientKey], { encoding: 'utf8' })
    if (identity.status !== 0) throw new Error(`ephemeral client key generation failed: ${identity.stderr}`)
    await writeFile(authorized, await readFile(`${clientKey}.pub`, 'utf8'), { mode: 0o600 })
    await mkdir(sshDirectory, { recursive: true, mode: 0o700 })
    const hostKeyParts = (await readFile(`${hostKey}.pub`, 'utf8')).trim().split(/\s+/)
    await writeFile(knownHosts, `[127.0.0.1]:${port} ${hostKeyParts[0]} ${hostKeyParts[1]}\n` + (originalKnownHosts?.toString('utf8') ?? ''), { mode: 0o600 })
    const temporaryHostConfig = `Host seamfold-p0-loopback\n  HostName 127.0.0.1\n  Port ${port}\n  User ${username}\n  IdentityFile ${clientKey}\n  IdentitiesOnly yes\n  IdentityAgent none\n  UserKnownHostsFile ${join(sshDirectory, 'known_hosts')}\n  StrictHostKeyChecking yes\n`;
    await writeFile(sshConfig, Buffer.concat([Buffer.from(temporaryHostConfig), originalSshConfig ?? Buffer.alloc(0)]), { mode: 0o600 })
    const systemPasswd = await readFile('/etc/passwd', 'utf8')
    const systemGroup = await readFile('/etc/group', 'utf8')
    assert.ok(!systemPasswd.split('\n').some(line => line.startsWith('sshd:')))
    await writeFile(passwdOverlay, `${systemPasswd.trimEnd()}\nsshd:x:65533:65533:OpenSSH privilege separation:/nonexistent:/usr/sbin/nologin\n`, { mode: 0o644 })
    await writeFile(groupOverlay, `${systemGroup.trimEnd()}\nsshd:x:65533:\n`, { mode: 0o644 })
    await mkdir(runtimeDir, { mode: 0o700 })
    await writeFile(sshdConfig, [
      `Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${hostKey}`, `PidFile ${sshdPid}`,
      `AuthorizedKeysFile ${authorized}`, 'StrictModes no', 'UsePAM no',
      'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PubkeyAuthentication yes',
      `AllowUsers ${username}`, 'AllowTcpForwarding yes', 'AllowStreamLocalForwarding local',
      'AllowAgentForwarding no', 'X11Forwarding no', 'PermitTTY no', 'UseDNS no', 'LogLevel ERROR', '',
    ].join('\n'), { mode: 0o600 })

    const driver = join(repo, 'docs/specs/001-shared-execution-world/fixtures/p0-gvisor-driver.mjs')
    const disconnectMarker = {
      command: "printf 'attempt\\n' >> disconnect.txt; printf 'disconnect-probe-running\\n'; exec sleep 115",
      text: 'disconnect-probe-running',
    }
    const config = {
      endpoint: objectServer.endpoint, token: objectServer.token, workspace, generation: 1,
      observer, driver, imageId, image: 'seamfold-p0-bash-probe:20261211', traceFile: helperModes, workspaceRoot,
      disconnectMarker,
    }
    await writeFile(nodeConfig, JSON.stringify(config), { mode: 0o600 })
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
    const kubectl = spawnSync('which', ['kubectl.exe'], { encoding: 'utf8' })
    const wsl = spawnSync('which', ['wsl.exe'], { encoding: 'utf8' })
    // The helper's trusted local runtime driver invokes Windows kubectl.exe/wsl.exe.
    const toolsPath = [...new Set([
      ...(kubectl.status === 0 ? [dirname(kubectl.stdout.trim())] : []),
      ...(wsl.status === 0 ? [dirname(wsl.stdout.trim())] : []),
    ])].join(':')
    const wrapper = [
      '#!/bin/sh', 'set -eu', 'test "$#" -eq 2', 'test "$1" = --disable-sigusr1', 'shift',
      `export PATH=${quote(`$PATH:${toolsPath}`)}`,
      `export SEAMFOLD_P0_HELPER_CONFIG=${quote(nodeConfig)}`,
      `export TSX_TSCONFIG_PATH=${quote(join(process.cwd(), 'tsconfig.base.json'))}`,
      `echo helper-wrapper-started >>${quote(helperLog)}`,
      `exec ${quote(node)} --import ${quote(tsxLoader)} "$@" 2>>${quote(helperLog)}`, '',
    ].join('\n')
    await writeFile(nodeWrapper, wrapper, { mode: 0o700 })
    await chmod(nodeWrapper, 0o700)

    const serverCommand = `set -eu; export LD_LIBRARY_PATH=${quote(sshdLibrary)}; mount --bind ${quote(join(sshdRoot, 'usr/lib/openssh'))} /usr/lib/openssh; mount --bind ${quote(passwdOverlay)} /etc/passwd; mount --bind ${quote(groupOverlay)} /etc/group; mount --bind ${quote(runtimeDir)} /run/sshd; chown root:root /run/sshd; chmod 0755 /run/sshd; getent passwd sshd >&2 || true; grep '^sshd:' /etc/passwd >&2 || true; exec ${quote(sshd)} -D -e -f ${quote(sshdConfig)}`
    sshdProcess = spawn('wsl.exe', [
      '-d', 'Ubuntu-26.04', '-u', 'root', '--', 'unshare', '--mount', '--propagation', 'private', '--', 'sh', '-lc', serverCommand,
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    sshdProcess.stdout.on('data', chunk => sshdOutput.push(Buffer.from(chunk)))
    sshdProcess.stderr.on('data', chunk => sshdOutput.push(Buffer.from(chunk)))
    await waitForLoopback(port, sshdProcess, () => Buffer.concat(sshdOutput).toString('utf8').slice(-4000))
    const sshProbe = spawnSync('ssh', ['-F', join(sshDirectory, 'config'), 'seamfold-p0-loopback', 'true'], { encoding: 'utf8' })
    if (sshProbe.status !== 0) throw new Error(`isolated SSH authentication failed: ${sshProbe.stderr}\n${Buffer.concat(sshdOutput).toString('utf8')}`)

    const store = new OssWorkspaceStore(new P0HttpWorkspaceObjects(objectServer.endpoint, objectServer.token), workspace)
    await store.advanceGeneration(0)
    client = new Context()
    await client.plugin(ctx => {
      ctx.provide('objectStore', store)
      ctx.provide('workspaceExecution', {
        pathFor: (prefix: string, relative: string) => active && prefix === workspace ? `${workspaceRoot}${relative ? `/${relative}` : ''}` : undefined,
      })
    })
    await client.plugin(DshOssFileSystem, { workspacePrefix: workspace, executionRoot: workspaceRoot, defaultSandboxMode: 'workspace-write' })
    await mountAgentLoopTestDependencies(client, { workingDirectory: true, systemPrompt: { includeRuntimeContext: false } })
    dshHome = await mkdtemp(join(tmpdir(), 'seamfold-p0-ssh-env-'))
    const helperHash = createHash('sha256').update(await readFile(helper)).digest('hex')
    try {
      await client.plugin(SshConnection, {
        host: 'seamfold-p0-loopback', launch: { kind: 'node-script', node: nodeWrapper },
        helper, helperHash, workspace: workspaceRoot, requestTimeoutMs: 90_000, leaseMs: 30_000,
      })
    } catch (error) {
      const helperErrors = await readFile(helperLog, 'utf8').catch(() => '')
      const modeEvents = await readFile(helperModes, 'utf8').catch(() => '')
      const serverErrors = Buffer.concat(sshdOutput).toString('utf8')
      throw new Error(`OpenSSH P0 helper startup failed: ${String(error)}\nhelper: ${helperErrors}\nsshd: ${serverErrors}`)
    }
    await client.plugin(SshSandboxProvider)
    await client.plugin(SshSubprocessRuntime)
    await client.plugin(BashEnv, { dshHome })
    await client.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot })
    await client.plugin(SandboxBashExecutor, { cwd: workspaceRoot, timeoutMs: 90_000 })
    await client.plugin(FsPolicy)
    await client.plugin(ToolFs, { applyPatch: false, readImage: false })
    await client.plugin(ToolBash, { enableRunInBackground: false, promoteOnTimeout: false })
    const harness = await mountAgentLoopTestHarness(client)
    const agent = await harness.create(sessionId, {}, { cwd: workspaceRoot })
    let count = 0
    const call = async (name: string, args: unknown) => {
      const callId = brandString<ToolCallId>(`openssh-p0-${++count}`)
      const result = await executeModelToolFixture(client!, {
        name, arguments: args, agent, callId, signal: new AbortController().signal,
      })
      evidence.recordCall(callId, name, result)
      return result
    }
    const tools = client.tools.getAll(agent).map(definition => projectToolSchema(definition, true))
      .sort((a, b) => a.name.localeCompare(b.name, 'en'))
    const schema = `${JSON.stringify(tools, null, 2)}\n`
    await expect(schema).toMatchFileSnapshot('./seamfold-p0-tool-schemas.json')
    const key = `${workspace}/sample.txt`
    expect((await call('write', { file_path: 'sample.txt', content: 'keep\nbefore' })).isError).toBe(false)
    const readCommand = await call('bash', { command: 'cat sample.txt', description: 'OpenSSH gVisor read' })
    const modeTraceNow = await readFile(helperModes, 'utf8').catch(() => '')
    if (readCommand.error) console.error('SSH P0 diagnostic', readCommand.error, readCommand.error.info, readCommand.error.cause)
    expect(readCommand.error, `${JSON.stringify(readCommand.error, (key, value) => key === 'cause' ? String(value) : value)}\n${modeTraceNow}\n${await readFile(helperLog, 'utf8').catch(() => '')}\n${Buffer.concat(sshdOutput).toString('utf8').slice(-1200)}`).toBeUndefined()
    const helperTrace = await readFile(helperLog, 'utf8').catch(() => '')
    expect(readCommand.value, `${JSON.stringify(readCommand.value)}\n${helperTrace}`).toMatchObject({ exitCode: 0, stdout: { text: 'keep\nbefore' } })
    const before = (await store.get(key))!
    evidence.file('write-bash-read', 'sample.txt', before)
    expect((await call('read', { file_path: 'sample.txt' })).isError).toBe(false)
    expect(await call('bash', { command: "printf 'keep\\nupdated' > sample.txt", description: 'OpenSSH gVisor update' }))
      .toMatchObject({ isError: false, value: { exitCode: 0 } })
    expect((await call('edit', { file_path: 'sample.txt', old_string: 'keep', new_string: 'stale' })).error)
      .toMatchObject({ info: { code: 'FS_STALE_VERSION' } })
    expect(await call('read', { file_path: 'sample.txt' })).toMatchObject({
      isError: false, value: { lines: [
        { number: 1, text: 'keep' }, { number: 2, text: 'updated' },
      ] },
    })
    const updated = (await store.get(key))!
    expect(Buffer.from(updated.body).toString()).toBe('keep\nupdated')
    expect(updated.version).not.toBe(before.version)
    evidence.file('bash-update-stale-edit', 'sample.txt', updated)
    expect((await call('read', { file_path: 'sample.txt' })).isError).toBe(false)
    expect((await call('edit', { file_path: 'sample.txt', old_string: 'updated', new_string: 'edited' })).isError).toBe(false)
    const editedRead = await call('bash', { command: 'cat sample.txt', description: 'OpenSSH gVisor edited read' })
    expect(editedRead.error, JSON.stringify(editedRead.error)).toBeUndefined()
    expect(editedRead.value).toMatchObject({ exitCode: 0, stdout: { text: 'keep\nedited' } })
    const edited = (await store.get(key))!
    evidence.file('edit-bash-read', 'sample.txt', edited)
    const editedVersion = edited.version
    setSandboxMode(agent.session, 'read-only')
    const denied = await call('bash', { command: "printf 'denied' > sample.txt", description: 'OpenSSH gVisor read-only denial' })
    expect(denied.error, JSON.stringify(denied.error)).toBeUndefined()
    expect(denied.value).toMatchObject({ exitCode: 1, sandbox: { mode: 'read-only', denied: true, enforcement: 'full' } })
    expect((await store.get(key))!.version).toBe(editedVersion)
    setSandboxMode(agent.session, 'workspace-write')
    expect(await call('bash', { command: "printf 'created' > generated.txt", description: 'OpenSSH gVisor create' }))
      .toMatchObject({ isError: false, value: { exitCode: 0 } })
    expect(JSON.stringify((await call('read', { file_path: 'generated.txt' })).content)).toContain('created')
    evidence.file('bash-create-read', 'generated.txt', (await store.get(`${workspace}/generated.txt`))!)
    expect(await store.activeExecution()).toBeUndefined()
    const marker = `${workspace}/mapping-marker.txt`
    const mappingCommand = {
      command: "for dir in / /control /tmp /dev/shm; do if (printf denied > \"${dir%/}/p0-outside-marker\") 2>/dev/null; then exit 92; fi; done; printf 'mapping control' > mapping-marker.txt",
      description: 'Probe OpenSSH workspace mapping and mount boundaries',
    }
    const executions = (trace: string) => trace.split('\n').filter(line => line.startsWith('execute ')).length
    const beforeControl = await readFile(helperModes, 'utf8')
    expect(beforeControl).toContain('read-only 1\n')
    expect(beforeControl).toContain('workspace-write 1\n')
    const positive = await call('bash', mappingCommand)
    expect(positive.error, positive.error?.message).toBeUndefined()
    expect(positive.value).toMatchObject({ exitCode: 0 })
    const beforeDenied = await readFile(helperModes, 'utf8')
    expect(executions(beforeDenied)).toBe(executions(beforeControl) + 1)
    const control = (await store.get(marker))!
    expect(Buffer.from(control.body).toString()).toBe('mapping control')
    evidence.file('mapping-positive-control', 'mapping-marker.txt', control)
    await store.delete(marker)

    const nested = `${workspaceRoot}/nested`
    await store.put(`${workspace}/nested/seed.txt`, Buffer.from('fixture'))
    await client.workingDirectory.set(agent, nested)
    await store.delete(`${workspace}/nested/seed.txt`)
    expect(await client.fs.stat(await client.fs.resolve(workspaceRoot))).toMatchObject({ type: 'directory' })
    active = false
    const spawnSpy = vi.spyOn(client.subprocess, 'spawn')
    expect(await call('bash', mappingCommand)).toMatchObject({ isError: true, error: { info: { code: 'FS_PERMISSION_DENIED' } } })
    expect(spawnSpy).not.toHaveBeenCalled()
    expect(client.workingDirectory.get(agent.session)).toBe(nested)
    expect(await readFile(helperModes, 'utf8')).toBe(beforeDenied)
    expect(await store.get(marker)).toBeUndefined()
    expect(await store.activeExecution()).toBeUndefined()
    spawnSpy.mockRestore()
    active = true
    await client.workingDirectory.set(agent, workspaceRoot)

    const disconnectKey = `${workspace}/disconnect.txt`
    expect(await store.get(disconnectKey)).toBeUndefined()
    const disconnectSpawn = vi.spyOn(client.subprocess, 'spawn')
    const interrupted = call('bash', { command: disconnectMarker.command, description: 'Disconnect the synthetic SSH execution' })
    let handle: SubprocessHandle | undefined
    let executionId: string | undefined
    await vi.waitFor(async () => {
      handle = disconnectSpawn.mock.results[0]?.value as SubprocessHandle | undefined
      const claim = await store.activeExecution()
      expect(handle).toBeDefined()
      expect(claim?.generation).toBe(1)
      executionId = claim!.executionId
      expect(await readFile(helperModes, 'utf8')).toContain(`disconnect-running ${executionId}\n`)
    }, { timeout: 100_000, interval: 500 })
    const sshChild = Reflect.get(client.ssh, 'child')
    expect(sshChild).toBeInstanceOf(ChildProcess)
    expect(sshChild.spawnfile).toBe('ssh')
    expect(sshChild.exitCode).toBeNull()
    const handleFailure = expect(handle!.done).rejects.toThrow(/SSH helper disconnected|outcome is unknown/i)
    expect(sshChild.kill('SIGKILL')).toBe(true)
    await handleFailure
    await expect(handle!.waitForExit()).rejects.toThrow(/SSH|disconnect|closed/i)
    const unknown = await interrupted
    expect(unknown.isError).toBe(true)
    expect(unknown.error?.message).toMatch(/disconnect|closed|SSH/i)
    await vi.waitFor(async () => {
      const trace = await readFile(helperModes, 'utf8')
      expect(trace).toContain(`disconnect-stopped ${executionId}\n`)
      expect(trace).toContain(`disconnect-disposed ${executionId}\n`)
      expect(await store.activeExecution()).toBeUndefined()
    }, { timeout: 85_000, interval: 500 })
    const afterDisconnect = await readFile(helperModes, 'utf8')
    expect(executions(afterDisconnect)).toBe(executions(beforeDenied) + 1)
    expect(disconnectSpawn).toHaveBeenCalledTimes(1)
    const published = (await store.get(disconnectKey))!
    expect(Buffer.from(published.body).toString()).toBe('attempt\n')
    evidence.file('ssh-disconnect-publication', 'disconnect.txt', published)
    evidence.report(schema, { rejectedStarts: 0, controlStarts: 1, cwdAfterRejection: nested }, executions(afterDisconnect), {
      executionId, clientOutcome: 'unknown', clientCleanup: 'unconfirmed', helperCleanup: 'confirmed', replayed: false,
    })
  } finally {
    await client?.fiber.dispose()
    if (originalSshConfig === undefined) await rm(sshConfig, { force: true })
    else {
      await writeFile(sshConfig, originalSshConfig, { mode: originalSshConfigMode ?? 0o600 })
      await chmod(sshConfig, originalSshConfigMode ?? 0o600)
    }
    if (originalKnownHosts === undefined) await rm(knownHosts, { force: true })
    else {
      await writeFile(knownHosts, originalKnownHosts, { mode: originalKnownHostsMode ?? 0o600 })
      await chmod(knownHosts, originalKnownHostsMode ?? 0o600)
    }
    try {
      await execute('wsl.exe', ['-d', 'Ubuntu-26.04', '-u', 'root', '--', 'sh', '-c', String.raw`
        pid_file=$1
        expected=$2
        if [ -f "$pid_file" ]; then
          pid=$(cat "$pid_file")
          case "$pid" in ''|*[!0-9]*) exit 1;; esac
          if [ -r "/proc/$pid/cmdline" ]; then
            command=$(tr '\000' ' ' < "/proc/$pid/cmdline")
            case "$command" in *"$expected"*) kill -TERM "$pid";; esac
          fi
        fi
      `, 'sshd-stop', sshdPid, sshd])
    } catch {}
    if (sshdProcess) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 2_000)
        timer.unref()
        sshdProcess!.once('close', () => { clearTimeout(timer); resolve() })
        sshdProcess!.kill('SIGTERM')
      })
    }
    await objectServer.close()
    await rm(scratch, { recursive: true, force: true })
    if (dshHome) await rm(dshHome, { recursive: true, force: true })
  }
}, 600_000)
