/** Bounded, observational stage timing. It grants no test or release qualification. */
import { AsyncLocalStorage } from "node:async_hooks"
import { randomUUID } from "node:crypto"
import { performance } from "node:perf_hooks"

export type CodevalancheStageIdentity = {
  sourceCommit?: string | null
  productVersion?: string | null
  channel?: string | null
  payloadProfile?: string | null
  variant?: string | null
  hostPlatform?: string | null
  hostArch?: string | null
  hardwareClass?: string | null
  cacheRegime?: string | null
  nodeVersion?: string | null
  nodeExecutableSha256?: string | null
  tauriCliVersion?: string | null
}
export type CodevalancheStageStamp = { at: string; monotonicMs: number }
export type CodevalancheStageMetrics = { bytesProcessed?: number | null; fileCount?: number | null; itemCount?: number | null; exitCode?: number | null }
export type CodevalancheStageCache = { state: "unknown" | "hit" | "miss" | "reused"; reason: string }
export type CodevalancheStageObservation = {
  id: number; parentId: number | null; name: string; kind: "operation" | "process"; exitCode: number | null
  startedAt: string; endedAt: string | null; wallMs: number | null; observationWallMs: number | null
  status: "running" | "passed" | "failed"
  bytesProcessed: number | null; fileCount: number | null; itemCount: number | null
  cache: CodevalancheStageCache
}
export type CodevalancheStageObservationReceipt = {
  schema: "codevalanche.stage-observations@1"
  qualification: "observation-only"
  runId: string
  identity: Required<CodevalancheStageIdentity>
  startedAt: string; endedAt: string | null
  complete: boolean; outcome: "passed" | "failed" | "incomplete" | "unknown"
  totalWallMs: number; measuredWallMs: number; unmeasuredWallMs: number; observationWallMs: number
  collectionErrors: number
  stages: CodevalancheStageObservation[]
}
type StageOptions<T> = { kind?: "operation" | "process"; cache?: CodevalancheStageCache; describeResult?: (result: T) => CodevalancheStageMetrics; describeFailure?: () => CodevalancheStageMetrics }
type InternalStage = CodevalancheStageObservation & { start: number; end: number | null; observationAtStart: number }

export function createCodevalancheStageObservations(input: {
  identity?: CodevalancheStageIdentity
  started?: CodevalancheStageStamp
  clock?: () => CodevalancheStageStamp
  publish?: (receipt: CodevalancheStageObservationReceipt) => void
  maxStages?: number
} = {}) {
  const clock = input.clock ?? (() => ({ at: new Date().toISOString(), monotonicMs: performance.now() }))
  const started = input.started ?? clock()
  const context = new AsyncLocalStorage<number>()
  const runId = randomUUID()
  const identity = Object.freeze({
    sourceCommit: input.identity?.sourceCommit ?? null, productVersion: input.identity?.productVersion ?? null,
    channel: input.identity?.channel ?? null, payloadProfile: input.identity?.payloadProfile ?? null,
    variant: input.identity?.variant ?? null, hostPlatform: input.identity?.hostPlatform ?? null,
    hostArch: input.identity?.hostArch ?? null, hardwareClass: input.identity?.hardwareClass ?? null,
    cacheRegime: input.identity?.cacheRegime ?? null, nodeVersion: input.identity?.nodeVersion ?? null,
    nodeExecutableSha256: input.identity?.nodeExecutableSha256 ?? null, tauriCliVersion: input.identity?.tauriCliVersion ?? null,
  })
  const stages: InternalStage[] = []
  const maxStages = input.maxStages ?? 512
  if (!Number.isSafeInteger(maxStages) || maxStages < 1) throw new Error("stage_observation_limit_invalid")
  let finished: CodevalancheStageStamp | null = null
  let outcome: "passed" | "failed" | "unknown" = "unknown"
  let collectionErrors = 0
  let observationWallMs = 0
  let finishedObservationWallMs: number | null = null

  function snapshot(): CodevalancheStageObservationReceipt {
    const end = finished ?? clock()
    const intervals = stages.flatMap((stage) => stage.end === null ? [] : [[stage.start, stage.end]])
      .sort((left, right) => left[0]! - right[0]!)
    let measured = 0, intervalStart: number | null = null, intervalEnd = 0
    for (const interval of intervals) {
      const start = interval[0]!, stop = interval[1]!
      if (intervalStart === null) { intervalStart = start; intervalEnd = stop }
      else if (start <= intervalEnd) intervalEnd = Math.max(intervalEnd, stop)
      else { measured += intervalEnd - intervalStart; intervalStart = start; intervalEnd = stop }
    }
    if (intervalStart !== null) measured += intervalEnd - intervalStart
    const totalWallMs = Math.max(0, end.monotonicMs - started.monotonicMs)
    const complete = finished !== null && stages.every((stage) => stage.status !== "running") && collectionErrors === 0
    return {
      schema: "codevalanche.stage-observations@1", qualification: "observation-only", runId, identity,
      startedAt: started.at, endedAt: finished?.at ?? null, complete,
      outcome: stages.some((stage) => stage.status === "failed") || outcome === "failed" ? "failed"
        : !complete ? "incomplete" : outcome,
      totalWallMs, measuredWallMs: measured, unmeasuredWallMs: Math.max(0, totalWallMs - measured),
      observationWallMs: finishedObservationWallMs ?? observationWallMs, collectionErrors,
      stages: stages.map(({ start: _start, end: _end, observationAtStart: _observationAtStart, ...stage }) => ({ ...stage, cache: { ...stage.cache } })),
    }
  }
  function publish() {
    if (!input.publish) return
    const before = clock().monotonicMs
    try { input.publish(snapshot()) } catch { collectionErrors += 1 }
    finally { observationWallMs += Math.max(0, clock().monotonicMs - before) }
  }
  function begin<T>(name: string, options?: StageOptions<T>): InternalStage | null {
    if (finished || stages.length >= maxStages || !/^[a-z0-9][a-z0-9._:/-]{0,119}$/iu.test(name)) {
      collectionErrors += 1
      publish()
      return null
    }
    const stamp = clock()
    const stage: InternalStage = {
      id: stages.length + 1, parentId: context.getStore() ?? null, name, kind: options?.kind ?? "operation", exitCode: null,
      start: stamp.monotonicMs, end: null, observationAtStart: observationWallMs,
      startedAt: stamp.at, endedAt: null, wallMs: null, observationWallMs: null, status: "running",
      bytesProcessed: null, fileCount: null, itemCount: null,
      cache: options?.cache ? { ...options.cache } : { state: "unknown", reason: "cache outcome not observed by this stage" },
    }
    stages.push(stage)
    publish()
    return stage
  }
  function settle<T>(stage: InternalStage, status: "passed" | "failed", value: T | undefined, options?: StageOptions<T>) {
    const stamp = clock()
    stage.end = stamp.monotonicMs
    stage.endedAt = stamp.at
    stage.wallMs = Math.max(0, stamp.monotonicMs - stage.start)
    stage.status = status
    stage.observationWallMs = Math.max(0, observationWallMs - stage.observationAtStart)
    const describeResult = options?.describeResult
    const describe = status === "passed" && describeResult ? () => describeResult(value!) : status === "failed" ? options?.describeFailure : undefined
    if (describe) {
      try {
        const metrics = describe()
        for (const field of ["bytesProcessed", "fileCount", "itemCount"] as const) {
          const count = metrics[field]
          if (count !== undefined && count !== null && (!Number.isSafeInteger(count) || count < 0)) throw new Error("stage_metric_invalid")
          stage[field] = count ?? null
        }
        if (metrics.exitCode !== undefined && metrics.exitCode !== null && !Number.isSafeInteger(metrics.exitCode)) throw new Error("stage_exit_code_invalid")
        stage.exitCode = metrics.exitCode ?? null
      } catch { collectionErrors += 1 }
    }
    publish()
  }
  function measureSync<T>(name: string, action: () => T, options?: StageOptions<T>): T {
    const stage = begin(name, options)
    if (!stage) return action()
    try {
      const result = context.run(stage.id, action)
      settle(stage, "passed", result, options)
      return result
    } catch (error) { settle(stage, "failed", undefined, options); throw error }
  }
  async function measureAsync<T>(name: string, action: () => Promise<T>, options?: StageOptions<T>): Promise<T> {
    const stage = begin(name, options)
    if (!stage) return action()
    try {
      const result = await context.run(stage.id, action)
      settle(stage, "passed", result, options)
      return result
    } catch (error) { settle(stage, "failed", undefined, options); throw error }
  }
  function finish(result: "passed" | "failed" | "unknown" = "unknown") {
    outcome = outcome === "failed" || result === "failed" ? "failed" : result
    if (!stages.some((stage) => stage.status === "running")) {
      finished ??= clock()
      finishedObservationWallMs ??= observationWallMs
    }
    publish()
    return snapshot()
  }
  return { measureSync, measureAsync, snapshot, finish }
}

export type CodevalancheStageObserver = ReturnType<typeof createCodevalancheStageObservations>
