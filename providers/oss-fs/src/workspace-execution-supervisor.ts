import { randomUUID } from 'node:crypto'
import type { OssWorkspaceStore } from './oss-workspace-store.ts'
import { assertProjectionBaseline, projectionChanges, type ObservedProjectionFile, type WorkspaceProjection } from './workspace-projection.ts'

/** One command bound to a disposable projection. Supplied by the trusted runtime driver. */
export interface ProjectedExecution<Outcome> {
  /** Prepare the volume and verify its effective policy before returning the seed capture. */
  prepare(signal: AbortSignal): Promise<readonly ObservedProjectionFile[]>
  execute(signal: AbortSignal): Promise<Outcome>
  /** Prove the entire command range is empty and the volume has no remaining writers. */
  stopAndConfirm(signal: AbortSignal): Promise<boolean>
  capture(signal: AbortSignal): Promise<readonly ObservedProjectionFile[]>
  dispose(signal: AbortSignal): Promise<void>
}

interface ExecuteProjection<Outcome> {
  readonly generation: number
  readonly mode: 'read-only' | 'workspace-write'
  readonly signal?: AbortSignal
  /** Construct the driver handle without allocating external resources. */
  create(projection: WorkspaceProjection, executionId: string): ProjectedExecution<Outcome>
}

export class WorkspaceExecutionBlocked extends Error {
  readonly executionId: string

  constructor(executionId: string, cause: unknown) {
    super('workspace execution could not be reconciled', { cause })
    this.executionId = executionId
  }
}

type CommandResult<Outcome> = { ok: true; outcome: Outcome } | { ok: false; error: unknown }

/** Coordinates process quiescence and authoritative effects before settling a command. */
export class WorkspaceExecutionSupervisor {
  private readonly store: OssWorkspaceStore
  private readonly cleanupTimeoutMs: number

  constructor(store: OssWorkspaceStore, cleanupTimeoutMs: number) {
    if (!Number.isSafeInteger(cleanupTimeoutMs) || cleanupTimeoutMs < 1 || cleanupTimeoutMs > 0x7fffffff) {
      throw new Error('execution cleanup timeout must be a positive finite timer duration')
    }
    this.store = store
    this.cleanupTimeoutMs = cleanupTimeoutMs
  }

  async run<Outcome>(request: ExecuteProjection<Outcome>): Promise<Outcome> {
    const { generation, mode } = request
    if (mode !== 'read-only' && mode !== 'workspace-write') throw new Error('unsupported workspace execution mode')
    const signal = request.signal ?? new AbortController().signal
    signal.throwIfAborted()
    const executionId = randomUUID()
    await this.store.claimExecution(generation, executionId)

    let execution: ProjectedExecution<Outcome> | undefined
    let launch: { projection: WorkspaceProjection; baseline: readonly ObservedProjectionFile[] } | undefined
    let result: CommandResult<Outcome>
    try {
      signal.throwIfAborted()
      const projection = await this.store.readProjection(generation, executionId)
      signal.throwIfAborted()
      execution = request.create(projection, executionId)
      const baseline = await execution.prepare(signal)
      assertProjectionBaseline(projection, baseline)
      await this.store.assertProjectionCurrent(projection.revision, executionId)
      signal.throwIfAborted()
      launch = { projection, baseline }
      result = { ok: true, outcome: await execution.execute(signal) }
    } catch (error) {
      result = { ok: false, error }
    }

    try {
      if (execution) {
        const cleanup = AbortSignal.timeout(this.cleanupTimeoutMs)
        if (!await execution.stopAndConfirm(cleanup)) throw new Error('command range is not confirmed empty')
        cleanup.throwIfAborted()
        if (launch) {
          const after = await execution.capture(cleanup)
          cleanup.throwIfAborted()
          const effects = projectionChanges(launch.projection, launch.baseline, after)
          if (mode === 'read-only' && effects.length) throw new Error('read-only execution modified its projection')
          await this.store.publishProjection(generation, effects, executionId)
        }
        await execution.dispose(cleanup)
        cleanup.throwIfAborted()
      }
      await this.store.releaseExecution(generation, executionId)
    } catch (error) {
      const cause = result.ok ? error : new AggregateError([result.error, error], 'execution and reconciliation failed')
      throw new WorkspaceExecutionBlocked(executionId, cause)
    }
    if (!result.ok) throw result.error
    return result.outcome
  }
}
