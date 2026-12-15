import { Buffer } from 'node:buffer'
import { PassThrough, type Readable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { SandboxProvider, SandboxUnavailableError, type ConfinedArgv, type SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import { SubprocessExecutableNotFoundError, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessCollect, SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec, SubprocessTerminalHandle } from '@deepseek-ai/dsh-subprocess'
import { OutputCollector, prepareManagedProcessBinding } from '@deepseek-ai/dsh-subprocess-local/output'
import type { WorkspaceExecutionBinding } from './dsh-filesystem.ts'
import { WorkspaceExecutionBlocked, type ProjectedExecution, type WorkspaceExecutionSupervisor } from './workspace-execution-supervisor.ts'
import type { WorkspaceProjection } from './workspace-projection.ts'

const marker = '/seamfold/internal/projected-bash'
const maxPendingCalls = 64
const callTtlMs = 5_000
const secretName = /^DSH_|KEY|PASSWORD|SECRET|TOKEN/i

export interface ProjectedBashCall {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly mode: SandboxPolicy['mode']
  readonly generation: number
  readonly env: Readonly<Record<string, string>>
  readonly stdin: string | undefined
  readonly input?: Readable
  readonly graceMs: number
}

export interface ProjectedDshAssembly extends WorkspaceExecutionBinding {
  readonly workspace: string
  readonly root: string
  readonly sessionId: SandboxPolicy['sessionId']
  readonly supervisor: WorkspaceExecutionSupervisor
  /** Returns a generation only while the trusted execution binding is ready. */
  generation(): number | undefined
  /** Construct a handle without allocating resources or starting a process. */
  create(
    call: ProjectedBashCall,
    projection: WorkspaceProjection,
    executionId: string,
    output: (stream: 'stdout' | 'stderr', chunk: Uint8Array) => void,
  ): ProjectedExecution<SubprocessOutcome>
}

interface PreparedCall {
  readonly argv: readonly string[]
  readonly generation: number
  readonly mode: SandboxPolicy['mode']
  readonly expires: number
  readonly signal: AbortSignal | undefined
}

/** Bind sandbox and subprocess to one trusted P0 execution scope. */
export function createProjectedDshProviders(scope: ProjectedDshAssembly): {
  ProjectedSandboxProvider: new (ctx: Context) => SandboxProvider
  ProjectedSubprocessRuntime: new (ctx: Context) => SubprocessRuntime
} {
  const { workspace, root, sessionId, supervisor } = scope
  if (!workspace || !posix.isAbsolute(root) || root === '/' || posix.normalize(root) !== root || root.endsWith('/')
    || root.includes('\\') || root.includes('\0')) throw new Error('a canonical projected workspace root is required')
  const pending = new Map<string, PreparedCall>()
  function bindingReady(cwd: string, generation: number): boolean {
    if (scope.generation() !== generation || cwd.includes('\\') || cwd.includes('\0') || posix.normalize(cwd) !== cwd) return false
    if (cwd !== root && !cwd.startsWith(`${root}/`)) return false
    return scope.pathFor(workspace, posix.relative(root, cwd)) === cwd
  }

  class ProjectedSandboxProvider extends SandboxProvider {
    override async confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): Promise<ConfinedArgv> {
      signal?.throwIfAborted()
      const generation = scope.generation()
      if (generation === undefined || !Number.isSafeInteger(generation) || generation < 1 || !bindingReady(root, generation)
        || policy.workspaceRoot !== root || (sessionId !== undefined && policy.sessionId !== sessionId) || policy.additionalWritableRoots?.length
        || (policy.mode !== 'read-only' && policy.mode !== 'workspace-write')
        || argv.length !== 3 || argv[0] !== 'bash' || argv[1] !== '-c' || argv[2]?.includes('\0')) {
        throw new SandboxUnavailableError(policy.mode, 'unsupported or unavailable projected execution binding')
      }
      const now = performance.now()
      for (const [id, record] of pending) {
        if (record.expires <= now || record.signal?.aborted) pending.delete(id)
      }
      if (pending.size >= maxPendingCalls) throw new SandboxUnavailableError(policy.mode, 'too many pending projected calls')
      const id = randomUUID()
      pending.set(id, { argv: ['/bin/bash', '-c', argv[2]!], generation, mode: policy.mode, expires: now + callTtlMs, signal })
      return { argv: [marker, id], enforcement: 'full', denialSignatures: ['read-only file system', 'permission denied'], runnerFailureRules: [] }
    }
  }

  class ProjectedSubprocessRuntime extends SubprocessRuntime {
    private readonly live = new Set<SubprocessHandle>()

    constructor(ctx: Context) {
      super(ctx)
      ctx.effect(() => async () => {
        const running = [...this.live]
        for (const handle of running) handle.terminate()
        await Promise.all(running.map(async handle => {
          await handle.waitForExit()
          await handle.done.catch(() => undefined)
        }))
      }, 'projected subprocess teardown')
    }

    override async resolveExecutable(command: string, _env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string> {
      signal?.throwIfAborted()
      const generation = scope.generation()
      if ((command === 'bash' || command === '/bin/bash') && generation !== undefined && bindingReady(root, generation)) return '/bin/bash'
      throw new SubprocessExecutableNotFoundError('executable is not available in the projected runtime')
    }

    override async terminalEnvironment(signal?: AbortSignal): Promise<{ platform: 'posix'; defaultShell: string }> {
      signal?.throwIfAborted()
      return { platform: 'posix', defaultShell: '/bin/bash' }
    }

    override async spawnTerminal(): Promise<SubprocessTerminalHandle> {
      throw new Error('P0 projected execution does not support PTY allocation')
    }

    override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
      spec.signal?.throwIfAborted()
      const id = spec.argv[1]
      const prepared = spec.argv[0] === marker && spec.argv.length === 2 && id !== undefined ? pending.get(id) : undefined
      if (id !== undefined && prepared !== undefined) pending.delete(id)
      if (!prepared || prepared.expires <= performance.now() || prepared.signal?.aborted || !bindingReady(spec.cwd, prepared.generation)) {
        throw new SandboxUnavailableError(prepared?.mode ?? 'read-only', 'missing, consumed or stale confinement record')
      }
      const { stdin, stdout, stderr, control } = spec.stdio
      if ((stdout !== 'pipe' && typeof stdout !== 'object') || (stderr !== 'pipe' && typeof stderr !== 'object')
        || control !== undefined || !positiveTimer(spec.graceMs)) throw new Error('unsupported projected Bash stdio or grace period')
      const input = stdin === 'pipe' ? new PassThrough() : undefined
      const stdoutPipe = stdout === 'pipe' ? new PassThrough() : undefined
      const stderrPipe = stderr === 'pipe' ? new PassThrough() : undefined
      const stdoutCollector = typeof stdout === 'object' ? createCollector(stdout, 'stdout') : undefined
      const stderrCollector = typeof stderr === 'object' ? createCollector(stderr, 'stderr') : undefined
      const collected = {
        ...(stdoutCollector === undefined ? {} : { stdout: stdoutCollector }),
        ...(stderrCollector === undefined ? {} : { stderr: stderrCollector }),
      }
      const call: ProjectedBashCall = {
        argv: prepared.argv, mode: prepared.mode, generation: prepared.generation, cwd: spec.cwd,
        stdin: typeof stdin === 'object' ? stdin.data : undefined, ...(input === undefined ? {} : { input }), graceMs: spec.graceMs,
        env: Object.fromEntries(Object.entries(spec.env ?? {}).filter(
          (entry): entry is [string, string] => entry[1] !== undefined && !secretName.test(entry[0]),
        )),
      }
      const controller = new AbortController()
      const signals = [controller.signal]
      if (spec.signal) signals.push(spec.signal)
      if (prepared.signal) signals.push(prepared.signal)
      const signal = AbortSignal.any(signals)
      const quiet = Promise.withResolvers<{ confirmed: true } | { confirmed: false; cause: unknown }>()
      const emit = (stream: 'stdout' | 'stderr', chunk: Uint8Array): void => {
        const bytes = Buffer.from(chunk)
        if (stream === 'stdout') {
          if (stdoutCollector) stdoutCollector.push(bytes)
          else if (stdoutPipe && !stdoutPipe.destroyed) stdoutPipe.write(bytes)
        } else if (stderrCollector) stderrCollector.push(bytes)
        else if (stderrPipe && !stderrPipe.destroyed) stderrPipe.write(bytes)
      }
      const done = supervisor.run({
        generation: call.generation, mode: call.mode, signal,
        create: (projection, executionId) => {
          if (projection.revision.workspace !== workspace || !bindingReady(call.cwd, call.generation)) {
            throw new SandboxUnavailableError(call.mode, 'projection no longer belongs to the execution binding')
          }
          const execution = scope.create(call, projection, executionId, emit)
          return {
            prepare: signal => execution.prepare(signal),
            execute: signal => {
              if (!bindingReady(call.cwd, call.generation)) throw new SandboxUnavailableError(call.mode, 'execution binding changed before launch')
              return execution.execute(signal)
            },
            stopAndConfirm: async signal => {
              const confirmed = await execution.stopAndConfirm(signal)
              if (confirmed) quiet.resolve({ confirmed: true })
              return confirmed
            },
            capture: signal => execution.capture(signal),
            dispose: signal => execution.dispose(signal),
          }
        },
      }).finally(() => {
        stdoutCollector?.seal()
        stderrCollector?.seal()
        if (stdoutPipe && !stdoutPipe.destroyed) stdoutPipe.end()
        if (stderrPipe && !stderrPipe.destroyed) stderrPipe.end()
        if (input && !input.destroyed && !input.writableEnded) input.end()
      })
      const handle: SubprocessHandle = {
        stdin: input, stdout: stdoutPipe, stderr: stderrPipe, control: undefined, collected, done,
        terminate: () => controller.abort(new Error('projected command terminated')),
        waitForExit: signal => waitForQuiescence(quiet.promise, signal),
      }
      this.live.add(handle)
      void done.then(() => {
        quiet.resolve({ confirmed: true })
        this.live.delete(handle)
      }, cause => {
        quiet.resolve(cause instanceof WorkspaceExecutionBlocked ? { confirmed: false, cause } : { confirmed: true })
        this.live.delete(handle)
      })
      return handle
    }
  }

  return { ProjectedSandboxProvider, ProjectedSubprocessRuntime }
}

function positiveTimer(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= 0x7fffffff
}

function createCollector(options: SubprocessCollect, label: string): OutputCollector {
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0
    || (options.spill && (!Number.isSafeInteger(options.spill.maxBytes) || options.spill.maxBytes < 0))) {
    throw new Error('invalid projected Bash output limit')
  }
  if (!options.spill) return new OutputCollector(options.maxBytes, label, undefined)
  const { spillDir, onSpillFailure } = prepareManagedProcessBinding()
  return new OutputCollector(options.maxBytes, label, { maxBytes: options.spill.maxBytes, dir: spillDir, onFailure: onSpillFailure })
}

async function waitForQuiescence(
  quiet: Promise<{ confirmed: true } | { confirmed: false; cause: unknown }>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false
  const aborted = Promise.withResolvers<false>()
  const onAbort = (): void => aborted.resolve(false)
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const result = await Promise.race([quiet, aborted.promise])
    if (result === false) return false
    if (!result.confirmed) throw result.cause
    return true
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}
