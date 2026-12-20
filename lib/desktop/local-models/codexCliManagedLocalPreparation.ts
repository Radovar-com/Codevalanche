import { AsyncLocalStorage } from "node:async_hooks"
import { traceCodevalancheRun } from "../codevalancheDesktopRunTrace.ts"
import { readCodevalancheDesktopLocalAiRuntimeState } from "./codevalancheDesktopLocalAiRuntimeLifecycleClient.ts"
import { managedLocalInstanceMatches, opaqueLocalCorrelationId, type ManagedLocalInstanceBinding } from "./codexCliManagedLocalInstance.ts"
import { waitForCodevalancheLocalEngineModelReady, type CodevalancheLocalEngineModelReadyWaitDependencies } from "./codevalancheDesktopLocalEngineModelReadyWait.ts"
import { retainManagedLocalRoundLease, ManagedLocalRoundLeaseTransportError, type ManagedLocalRoundLease, type ManagedLocalRoundLeaseTransport, type ManagedLocalRoundRequestAuthority } from "./managedLocalRoundLease.ts"

type Step = "admission" | "workspace_baseline" | "git_inventory_diff" | "git_inventory_safety" | "plugins_static" | "plugins_authority" | "plugin_revalidation" | "preview_resolution" | "model_acquisition" | "model_load" | "config_write" | "spawn" | "first_token" | "first_visible_word" | "native_compaction"
type Fields = Record<string, string | number | boolean | null>
type Trace = (step: string, fields: Fields) => void
export type ManagedLocalPreparation = {
  readonly runId: string
  readonly binding: ManagedLocalInstanceBinding | undefined
  readonly roundRequestAuthority: ManagedLocalRoundRequestAuthority | undefined
  mark(step: Step, phase: "start" | "end" | "event", fields?: Fields): void
  measure<T>(step: Step, work: () => Promise<T>): Promise<T>
  observe(method: string, params: unknown, rootThreadId?: string | null): void
  firstToken(): void
  assertCurrent(): Promise<void>
  dispose(): Promise<void>
  modelReady: ReturnType<typeof waitForCodevalancheLocalEngineModelReady>
}
const scope = new AsyncLocalStorage<ManagedLocalPreparation>()
export { opaqueLocalCorrelationId }
// The held Round's Codex operation (L4/S20) travels with the preparation that holds it.
export { bindManagedRoundCodexThreadConfig, claimManagedRoundForCodexHome, createManagedRoundCodexOperation, redactManagedRoundCodexText } from "./managedLocalRoundCodexConfig.ts"

/** Cancellation wins even if an independent filesystem/native read has not settled. */
async function awaitManagedLocalStep<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => { abort = () => reject(signal.reason ?? new Error("codex_cli_cancelled")); signal.addEventListener("abort", abort, { once: true }) })
  try { return await Promise.race([work, cancelled]) } finally { signal.removeEventListener("abort", abort) }
}

export function createManagedLocalPreparation(input: {
  runId: string; signal: AbortSignal; modelId: string; modelTag: string; modelLabel: string
  wait?: typeof waitForCodevalancheLocalEngineModelReady
  deps?: CodevalancheLocalEngineModelReadyWaitDependencies
  onLoading: (elapsedMs: number) => void
  now?: () => number
  trace?: Trace
  admissionStartedAt?: number
  admissionEndedAt?: number
  roundLeaseTransport?: ManagedLocalRoundLeaseTransport
  acquisitionId?: string
  requireRoundLease?: boolean
}): ManagedLocalPreparation {
  const now = input.now ?? (() => performance.now())
  const runId = opaqueLocalCorrelationId(input.runId)
  const enteredAt = input.admissionStartedAt ?? now()
  // Rows are keyed by the raw run id like every other run-trace line; the
  // opaque id the facade journals rides beside it as `localRunId`.
  const trace: Trace = input.trace ?? ((step, fields) => traceCodevalancheRun(input.runId, step, fields))
  const pending = new Map<Step, number>()
  const once = new Set<Step>()
  let binding: ManagedLocalInstanceBinding | undefined
  let roundLease: ManagedLocalRoundLease | undefined, disposed = false
  let turnId: string | null = null
  let loading = false
  let initialReady: boolean | null = null
  let lastLoading = -Infinity
  const controller = new AbortController()
  const signal = AbortSignal.any([input.signal, controller.signal])
  const mark = (step: Step, phase: "start" | "end" | "event", fields: Fields = {}) => {
    const at = now()
    if (phase === "start") pending.set(step, at)
    const startedAt = pending.get(step)
    trace(`local_preparation.${step}.${phase}`, { localRunId: runId, turnId, planId: binding?.planVersion ?? null, sinceRunEnterMs: Math.max(0, at - enteredAt),
      ...(phase === "end" ? { elapsedMs: startedAt === undefined ? 0 : Math.max(0, at - startedAt) } : {}), ...fields })
    if (phase === "end") pending.delete(step)
  }
  const api: ManagedLocalPreparation = {
    runId,
    get binding() { return binding },
    get roundRequestAuthority() { return disposed || signal.aborted ? undefined : roundLease?.requestAuthority },
    mark,
    async measure<T>(step: Step, work: () => Promise<T>): Promise<T> {
      signal.throwIfAborted()
      mark(step, "start")
      try { return await awaitManagedLocalStep(signal, scope.run(api, work)) }
      finally { mark(step, "end", { cancelled: signal.aborted }) }
    },
    observe(method: string, params: unknown, rootThreadId?: string | null) {
      if (!["turn/started", "item/started", "item/completed", "item/agentMessage/delta"].includes(method)) return
      if (!params || typeof params !== "object") return
      const record = params as Record<string, unknown>
      const thread = record.thread && typeof record.thread === "object" ? record.thread as Record<string, unknown> : null
      const eventThreadId = (typeof record.threadId === "string" ? record.threadId.trim() : "") || (typeof thread?.id === "string" ? thread.id.trim() : "")
      if (rootThreadId && eventThreadId && eventThreadId !== rootThreadId) return
      const turn = record.turn && typeof record.turn === "object" ? record.turn as Record<string, unknown> : null
      const id = typeof record.turnId === "string" ? record.turnId : typeof turn?.id === "string" ? turn.id : null
      if (id) turnId = opaqueLocalCorrelationId(id)
      const item = record.item && typeof record.item === "object" ? record.item as Record<string, unknown> : null
      if (item?.type === "contextCompaction" && (method === "item/started" || method === "item/completed")) {
        mark("native_compaction", method === "item/started" ? "start" : "end", { purpose: "native_compaction", authority: "native_contextCompaction_item" })
      }
      const visible = method === "item/agentMessage/delta" ? record.delta
        : method === "item/completed" && item?.type === "agentMessage" ? item.text : null
      if (typeof visible === "string" && visible.trim() && !once.has("first_visible_word")) {
        once.add("first_visible_word"); mark("first_visible_word", "event")
      }
    },
    firstToken() { if (!once.has("first_token")) { once.add("first_token"); mark("first_token", "event") } },
    async assertCurrent() {
      signal.throwIfAborted()
      if (!binding) return // Synthetic transport fixtures have no native instance.
      const current = await awaitManagedLocalStep(signal, (input.deps?.readRuntimeState ?? readCodevalancheDesktopLocalAiRuntimeState)())
      signal.throwIfAborted()
      if (!managedLocalInstanceMatches(binding, current, input.modelTag)) throw new Error("local_engine_instance_changed")
    },
    async dispose() {
      if (disposed) return
      disposed = true; controller.abort(new Error("local_preparation_released"))
      await roundLease?.release()
    },
    modelReady: Promise.resolve({ ok: true as const }) as ReturnType<typeof waitForCodevalancheLocalEngineModelReady>,
  }
  if (input.admissionStartedAt !== undefined) {
    pending.set("admission", input.admissionStartedAt)
    const end = input.admissionEndedAt ?? now()
    mark("admission", "end", { elapsedMs: Math.max(0, end - input.admissionStartedAt), sinceRunEnterMs: Math.max(0, end - enteredAt) })
  }
  api.modelReady = api.measure("model_acquisition", async () => {
    const outcome = await (input.wait ?? waitForCodevalancheLocalEngineModelReady)({
      modelId: input.modelId, modelTag: input.modelTag, modelLabel: input.modelLabel, signal,
      // This IS the start of a new run, before it binds an instance: the one
      // boundary at which a changed Default context may reload a held model.
      replanIfStale: true,
      onProgress: progress => {
        if (progress.phase === "requested") return
        initialReady ??= progress.statusRead === "answered" && progress.observedStatus === "ready" && progress.observedTag === input.modelTag
        if (progress.loadRequested && !loading) { loading = true; mark("model_load", "start", { cold: true, authority: "native_load_requested" }) }
        if (progress.statusRead !== "answered" || progress.observedTag !== input.modelTag || progress.observedStatus !== "starting") return
        if (!loading) { loading = true; mark("model_load", "start", { cold: true }) }
        if (now() - lastLoading >= 5000) { lastLoading = now(); input.onLoading(progress.elapsedMs) }
      },
    }, input.deps)
    if (outcome.ok) binding = outcome.instanceBinding
    if (outcome.ok && input.requireRoundLease && !input.roundLeaseTransport) throw new ManagedLocalRoundLeaseTransportError("local_round_lease_transport_required")
    if (outcome.ok && input.roundLeaseTransport && !binding) throw new ManagedLocalRoundLeaseTransportError("local_round_lease_binding_unavailable")
    if (outcome.ok && binding && input.roundLeaseTransport) {
      const held = await retainManagedLocalRoundLease({ transport: input.roundLeaseTransport, modelTag: input.modelTag, roundId: runId, binding, signal, acquisitionId: input.acquisitionId,
        onRelease: result => mark("model_acquisition", "event", { roundReleaseState: result.state }) })
      if (signal.aborted) { await held.release(); signal.throwIfAborted() }
      roundLease = held
    }
    if (loading) mark("model_load", "end", { cold: true, ready: outcome.ok })
    else mark("model_load", "event", { cold: initialReady ? false : null, ready: outcome.ok })
    return outcome.ok && roundLease ? { ...outcome, contextWindowTokens: roundLease.binding.contextWindowTokens, instanceBinding: roundLease.binding } : outcome
  })
  // The baseline may fail/Stop before the parallel observation is joined.
  void api.modelReady.catch(() => undefined)
  return api
}

function measureManagedLocalPreparation<T>(preparation: ManagedLocalPreparation | null, step: Step, work: () => Promise<T>): Promise<T> {
  return preparation ? preparation.measure(step, work) : work()
}
export function measureManagedLocalGitInventory<T>(kind: "diff" | "safety", work: () => Promise<T>): Promise<T> {
  return measureManagedLocalPreparation(scope.getStore() ?? null, kind === "diff" ? "git_inventory_diff" : "git_inventory_safety", work)
}
