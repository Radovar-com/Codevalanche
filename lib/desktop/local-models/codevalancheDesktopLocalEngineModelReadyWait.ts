/**
 * Waits for a specific local model to finish loading before a harness child
 * is spawned against it — worker5, 20260903, the "Run failed 0s" defect.
 *
 * WHY THIS EXISTS. `ensureLocalEngineStartedForRun`
 * (app/api/codevalanche-desktop/agent/_externalHarnessRuntime.ts) only proves
 * the CONTROL PLANE (engine-control) is reachable, which answers instantly
 * once the process exists. It says nothing about whether the requested
 * model's weights have finished loading into llama-server. The owner's
 * reproduction pressed Start on Qwen3.8 27B in Settings, then immediately
 * opened a new conversation and sent a prompt: the control plane was already
 * up (fast), so `resolveLocalEngineLaunch` returned `ok: true` in
 * milliseconds and the harness child was spawned right away — racing the
 * very 16 GB load its own Start press had just kicked off. The first request
 * hit a model that was not there yet, and the run failed in under a second
 * with no visible cause ("Running desktop agent 7s" then "Run failed 0s").
 *
 * The engine ALREADY tracks the distinction this fix needs:
 * `readCodevalancheDesktopLocalAiRuntimeState()` reports `status: "starting"`
 * separately from `"ready"`, plus `modelReady` and which `tag` is held.
 * Nothing here invents new engine state — it only waits on state the engine
 * already publishes, and starts the model itself when nothing has, so a run
 * does not fail merely because Settings was never the door the owner used.
 *
 * WHAT THIS DOES NOT DO. There is no numeric load percentage: the Rust
 * runtime snapshot (`desktop/native/rust/engine-host/codevalanche-engine-control/src/runtime.rs`,
 * `RuntimeSupervisor::snapshot`) reports only the `Phase::Starting` /
 * `Phase::Ready` boundary, not bytes-loaded. A "loading model X — 45%"
 * affordance needs a Rust-side load-progress field threaded through that
 * snapshot; this wait is the TS-side half — it keeps the run legitimately
 * "in progress" (the existing "Running desktop agent Ns" indicator keeps
 * counting) instead of failing instantly, but the number itself is future
 * work owned by the Rust engine host.
 */

import {
  executeCodevalancheDesktopLocalAiRuntimeLifecycleAction,
  type CodevalancheDesktopLocalAiRuntimeLifecycleDependencies,
} from "./codevalancheDesktopLocalAiRouteRuntimeLifecycle.ts"
import {
  readCodevalancheDesktopLocalAiRuntimeState,
  type CodevalancheDesktopLocalAiRuntimeFetch,
  type CodevalancheDesktopLocalAiRuntimeStatusRead,
  type CodevalancheManagedEngineModelRuntimeStatus,
  type CodevalancheDesktopLocalAiRuntimeState,
} from "./codevalancheDesktopLocalAiRuntimeLifecycleClient.ts"
import { Effect, Option } from "effect"
import { readManagedLocalInstanceBinding, type ManagedLocalInstanceBinding } from "./codexCliManagedLocalInstance.ts"

export type CodevalancheLocalEngineModelReadyOutcome =
  | { readonly ok: true; readonly contextWindowTokens?: number; readonly instanceBinding?: ManagedLocalInstanceBinding }
  | { readonly ok: false; readonly code: string; readonly message: string }

export type CodevalancheLocalEngineModelReadyWaitDependencies = {
  readonly readRuntimeState?: (fetchImpl?: CodevalancheDesktopLocalAiRuntimeFetch) => Promise<CodevalancheDesktopLocalAiRuntimeState>
  readonly startModel?: typeof executeCodevalancheDesktopLocalAiRuntimeLifecycleAction
  readonly runtimeLifecycleDeps?: CodevalancheDesktopLocalAiRuntimeLifecycleDependencies
  readonly sleep?: (ms: number) => Promise<void>
  readonly now?: () => number
}

/** 3 minutes: generous for a 27 GB GGUF loading from a slow disk. */
export const CODEVALANCHE_LOCAL_ENGINE_MODEL_READY_WAIT_TIMEOUT_MS = 180_000
export const CODEVALANCHE_LOCAL_ENGINE_MODEL_READY_WAIT_POLL_INTERVAL_MS = 1_500

function readyModelOutcome(runtime: CodevalancheDesktopLocalAiRuntimeState): CodevalancheLocalEngineModelReadyOutcome {
  const context = runtime.contextWindowTokens
  const instanceBinding = readManagedLocalInstanceBinding(runtime)
  return { ok: true, ...(Number.isSafeInteger(context) && (context as number) > 0 ? { contextWindowTokens: context as number } : {}), ...(instanceBinding ? { instanceBinding } : {}) }
}

function isCodevalancheLocalEngineModelReady(
  runtime: CodevalancheDesktopLocalAiRuntimeState,
  modelTag: string,
): boolean {
  return runtime.tag === modelTag && runtime.status === "ready" && runtime.modelReady
}

/**
 * WHAT AN ACQUISITION IS (H06, mandate 13.2/13.3/20.4).
 *
 * The engine owns the load — D1 gave `RuntimeSupervisor` begin/wait/commit, the
 * handshake outside the observational mutex, and a generation that fences a
 * startup line arriving after a Stop, and `runtime.rs`'s
 * `two_requesters_share_one_load_and_one_giving_up_leaves_it_ready` proves two
 * requesters get ONE child. What was still split was the TypeScript side: every
 * consumer (the `/local-ai` Start press, the Claude and Codex loopback routes,
 * the DeepSeek Harness route) assembled its own "is it loaded yet, and if not,
 * load it" sequence. Two requesters that arrived in the same tick therefore each
 * read "nothing is loading this tag" and each sent the engine its own
 * `start_model`, and no requester could see, name, or join another's load.
 *
 * An ACQUISITION is that missing handle: one operation per engine surface and
 * model tag, with an id, a progress channel every requester reads, and
 * per-requester abandonment. It carries the engine's own `generation` alongside
 * its id, because the engine — not this module — is the operation's owner; the
 * id here names the TypeScript-side join, not a second lifecycle.
 *
 * ABANDONMENT IS NOT CANCELLATION. A requester's signal detaches that requester
 * and nothing else: no stop is sent, the load the others depend on keeps going,
 * and a later requester joins the same operation. Stopping a model remains the
 * separate `stop_model` action, which is a decision, not a side effect of a
 * cancelled turn.
 */
type CodevalancheLocalEngineModelAcquisitionPhase =
  /** Asked for; the first snapshot has not been read yet. */
  | "requested"
  /** The engine holds this tag and is bringing the weights up. */
  | "loading"
  | "ready"
  | "failed"
  /** The engine is provably not answering. */
  | "unavailable"

export type CodevalancheLocalEngineModelAcquisitionProgress = {
  /** Our lifecycle request began; this is intent, not a fabricated runtime status. */
  readonly loadRequested?: boolean
  readonly operationId: string
  readonly modelId: string
  readonly modelTag: string
  readonly phase: CodevalancheLocalEngineModelAcquisitionPhase
  /**
   * The engine's own operation handle. `RuntimeSupervisor` bumps it on every
   * start and stop, so a requester can tell "still my load" from "replaced".
   */
  readonly engineGeneration: number
  readonly observedStatus: CodevalancheManagedEngineModelRuntimeStatus
  /**
   * The tag the engine said it holds in that same snapshot, or null. L2-G: a
   * run's "loading <model>" sentence is true only when this is the run's own
   * tag; `phase: "loading"` alone also covers a snapshot of another model.
   */
  readonly observedTag?: string | null
  readonly statusRead: CodevalancheDesktopLocalAiRuntimeStatusRead
  readonly elapsedMs: number
}

export type CodevalancheLocalEngineModelAcquisitionResult = {
  readonly operationId: string
  readonly outcome: CodevalancheLocalEngineModelReadyOutcome
  /** The last progress the operation published to this requester. */
  readonly progress: CodevalancheLocalEngineModelAcquisitionProgress
}

type CodevalancheLocalEngineModelAcquisitionOperation = {
  readonly operationId: string
  readonly modelId: string
  readonly modelTag: string
  progress: CodevalancheLocalEngineModelAcquisitionProgress
  readonly listeners: Set<(progress: CodevalancheLocalEngineModelAcquisitionProgress) => void>
  /**
   * How many requesters are still waiting. The operation observes the engine
   * only while at least one is: when the last one abandons, the OBSERVATION
   * stops — the load does not. Nothing is stopped, nothing is unloaded, and the
   * next requester opens a fresh observation which finds the engine already
   * holding this tag and simply waits for it.
   */
  requesters: number
  readonly abandoned: AbortController
  settled: Promise<CodevalancheLocalEngineModelReadyOutcome>
}

type CodevalancheLocalEngineModelAcquisitionGlobal = typeof globalThis & {
  __codevalancheLocalEngineModelAcquisitions?: Map<string, CodevalancheLocalEngineModelAcquisitionOperation>
  __codevalancheLocalEngineModelAcquisitionCounter?: number
}

const acquisitionGlobal = globalThis as CodevalancheLocalEngineModelAcquisitionGlobal

function acquisitionRegistry(): Map<string, CodevalancheLocalEngineModelAcquisitionOperation> {
  if (!acquisitionGlobal.__codevalancheLocalEngineModelAcquisitions) {
    acquisitionGlobal.__codevalancheLocalEngineModelAcquisitions = new Map()
  }
  return acquisitionGlobal.__codevalancheLocalEngineModelAcquisitions
}

/**
 * Which ENGINE a requester is talking to. Production callers inject no engine
 * dependencies at all, so they all resolve to the one real surface and share
 * its operations. A caller that injects its own reader/starter is talking to a
 * different engine — a fixture — and gets its own operations, keyed by the
 * identity of the dependency object it passed.
 */
const injectedEngineSurfaces = new WeakMap<object, string>()

function resolveEngineSurfaceKey(deps: CodevalancheLocalEngineModelReadyWaitDependencies): string {
  if (!deps.readRuntimeState && !deps.startModel) return "engine"
  const existing = injectedEngineSurfaces.get(deps)
  if (existing) return existing
  acquisitionGlobal.__codevalancheLocalEngineModelAcquisitionCounter =
    (acquisitionGlobal.__codevalancheLocalEngineModelAcquisitionCounter ?? 0) + 1
  const minted = `surface:${acquisitionGlobal.__codevalancheLocalEngineModelAcquisitionCounter}`
  injectedEngineSurfaces.set(deps, minted)
  return minted
}

function publishAcquisitionProgress(
  operation: CodevalancheLocalEngineModelAcquisitionOperation,
  progress: CodevalancheLocalEngineModelAcquisitionProgress,
): void {
  operation.progress = progress
  for (const listener of operation.listeners) {
    try {
      listener(progress)
    } catch {
      // A requester's own progress handler must never end the shared load.
    }
  }
}

function projectAcquisitionPhase(
  runtime: CodevalancheDesktopLocalAiRuntimeState,
  modelTag: string,
): CodevalancheLocalEngineModelAcquisitionPhase {
  if (isCodevalancheLocalEngineModelReady(runtime, modelTag)) return "ready"
  if (runtime.statusRead === "unavailable") return "unavailable"
  if (runtime.status === "error") return "failed"
  return "loading"
}

/**
 * Acquire a local model: join the operation that already owns this tag, or open
 * one. Never throws; the outcome is typed the same way the wait below reports
 * it, so a refusal keeps its real reason.
 *
 * The operation's budget (`timeoutMs`, `pollIntervalMs`) is the one it was
 * opened with — a load has one clock, not one per joiner.
 */
export async function acquireCodevalancheLocalEngineModel(
  input: {
    readonly modelId: string
    readonly modelTag: string
    readonly modelLabel: string
    readonly signal?: AbortSignal
    readonly timeoutMs?: number
    readonly pollIntervalMs?: number
    /**
     * A requester preparing a NEW agent run: a held model whose plan the
     * engine reports as stale (`planInputsCurrent: false`, a changed Default
     * context) is replanned before the run binds its window. Unset everywhere
     * else, so a Settings Start press or a loopback route keeps the held model.
     */
    readonly replanIfStale?: boolean
    readonly onProgress?: (progress: CodevalancheLocalEngineModelAcquisitionProgress) => void
  },
  deps: CodevalancheLocalEngineModelReadyWaitDependencies = {},
): Promise<CodevalancheLocalEngineModelAcquisitionResult> {
  const registry = acquisitionRegistry()
  // A replanning requester never joins (or is joined by) a plain one: joining
  // a Settings Start press would hand a new run a plan it asked to refresh.
  const key = `${resolveEngineSurfaceKey(deps)}::${input.modelTag}${input.replanIfStale === true ? "::replan" : ""}`
  const abandonedOutcome = (): CodevalancheLocalEngineModelReadyOutcome => ({
    ok: false,
    code: "local_engine_model_wait_aborted",
    message: `The run was cancelled while ${input.modelLabel} was loading.`,
  })
  // A requester that has already given up opens nothing. Reporting an operation
  // someone else owns is fine; starting one for a cancelled turn is not.
  if (input.signal?.aborted) {
    const running = registry.get(key)
    return {
      operationId: running?.operationId ?? "",
      outcome: abandonedOutcome(),
      progress: running?.progress ?? {
        operationId: "",
        modelId: input.modelId,
        modelTag: input.modelTag,
        phase: "requested",
        engineGeneration: 0,
        observedStatus: "unknown",
        statusRead: "timed_out",
        elapsedMs: 0,
      },
    }
  }
  let joined: CodevalancheLocalEngineModelAcquisitionOperation | undefined
  const listener = input.onProgress
  const requester = Effect.gen(function* () {
    const held = yield* Effect.acquireRelease(Effect.sync(() => {
      let operation = registry.get(key)
      if (!operation) {
        acquisitionGlobal.__codevalancheLocalEngineModelAcquisitionCounter =
          (acquisitionGlobal.__codevalancheLocalEngineModelAcquisitionCounter ?? 0) + 1
        const opened: CodevalancheLocalEngineModelAcquisitionOperation = {
          operationId: `local-model-acquisition-${acquisitionGlobal.__codevalancheLocalEngineModelAcquisitionCounter}`,
          modelId: input.modelId,
          modelTag: input.modelTag,
          listeners: new Set(),
          requesters: 0,
          abandoned: new AbortController(),
          progress: {
            operationId: `local-model-acquisition-${acquisitionGlobal.__codevalancheLocalEngineModelAcquisitionCounter}`,
            modelId: input.modelId,
            modelTag: input.modelTag,
            phase: "requested",
            engineGeneration: 0,
            observedStatus: "unknown",
            statusRead: "timed_out",
            elapsedMs: 0,
          },
          settled: Promise.resolve({ ok: true }),
        }
        registry.set(key, opened)
        // Opened synchronously, before the first await, so a requester arriving in
        // the SAME tick joins this operation instead of opening a second one. This
        // requester is counted before the loop starts, so the loop can never see
        // "nobody is waiting" between opening and joining.
        opened.requesters += 1
        opened.settled = Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Effect.sync(() => {
            if (registry.get(key) === opened) registry.delete(key)
          }))
          return yield* runCodevalancheLocalEngineModelAcquisition(opened, input, deps)
        })), { signal: opened.abandoned.signal })
        void opened.settled.catch(() => undefined)
        operation = opened
      } else {
        operation.requesters += 1
      }

      joined = operation
      if (listener) {
        joined.listeners.add(listener)
        // What the operation knows right now, so a joiner is not blind until the
        // next poll.
        try {
          listener(joined.progress)
        } catch {
          // See publishAcquisitionProgress.
        }
      }
      return operation
    }), (joined) => Effect.sync(() => {
      if (listener) joined.listeners.delete(listener)
      joined.requesters -= 1
      // The last requester left: stop OBSERVING. The engine keeps whatever it is
      // doing — abandoning a wait has never been, and must not become, a stop.
      if (joined.requesters <= 0) {
        joined.abandoned.abort()
        // A read or poll may still be settling. New requesters must observe the
        // engine afresh instead of inheriting this observation's cancellation.
        if (registry.get(key) === joined) registry.delete(key)
      }
    }))
    const outcome = yield* Effect.tryPromise({ try: () => held.settled, catch: (error) => error })
    return { operationId: held.operationId, outcome, progress: held.progress }
  }).pipe(Effect.scoped)
  try {
    return await Effect.runPromise(requester, { signal: input.signal })
  } catch (error) {
    if (input.signal?.aborted && joined) {
      return { operationId: joined.operationId, outcome: abandonedOutcome(), progress: joined.progress }
    }
    throw error
  }
}

function runCodevalancheLocalEngineModelAcquisition(
  operation: CodevalancheLocalEngineModelAcquisitionOperation,
  input: {
    readonly modelId: string
    readonly modelTag: string
    readonly modelLabel: string
    readonly timeoutMs?: number
    readonly pollIntervalMs?: number
    readonly replanIfStale?: boolean
  },
  deps: CodevalancheLocalEngineModelReadyWaitDependencies,
): Effect.Effect<CodevalancheLocalEngineModelReadyOutcome, unknown> {
  const timeoutMs = input.timeoutMs ?? CODEVALANCHE_LOCAL_ENGINE_MODEL_READY_WAIT_TIMEOUT_MS
  const now = deps.now ?? Date.now
  const openedAt = now()
  const deadline = openedAt + timeoutMs
  const timedOut = (): CodevalancheLocalEngineModelReadyOutcome => ({
    ok: false,
    code: "local_engine_model_load_timeout",
    message: `${input.modelLabel} did not finish loading within ${Math.round(timeoutMs / 1000)}s.`,
  })
  return Effect.gen(function* () {
    const readRuntimeState = deps.readRuntimeState ?? readCodevalancheDesktopLocalAiRuntimeState
    const startModel = deps.startModel ?? executeCodevalancheDesktopLocalAiRuntimeLifecycleAction
    const read = Effect.tryPromise({ try: () => readRuntimeState(), catch: (error) => error })
    const sleep = (ms: number) => deps.sleep
      ? Effect.tryPromise({ try: () => deps.sleep!(ms), catch: (error) => error })
      : Effect.sleep(ms)
    const pollIntervalMs = input.pollIntervalMs ?? CODEVALANCHE_LOCAL_ENGINE_MODEL_READY_WAIT_POLL_INTERVAL_MS
    const observe = (runtime: CodevalancheDesktopLocalAiRuntimeState) => {
      publishAcquisitionProgress(operation, {
        operationId: operation.operationId,
        modelId: operation.modelId,
        modelTag: operation.modelTag,
        phase: projectAcquisitionPhase(runtime, input.modelTag),
        engineGeneration: runtime.generation,
        observedStatus: runtime.status,
        observedTag: runtime.tag,
        statusRead: runtime.statusRead,
        elapsedMs: Math.max(0, now() - openedAt),
      })
      return runtime
    }

    let runtime = observe(yield* read)
    if (now() >= deadline) return timedOut()
    // A read that ran out of time is not an observation (D1, 14.1). It is not
    // evidence that the engine is gone, and it is not evidence that nothing is
    // loading this tag either — so it is re-read rather than acted on, and the
    // decisions below are taken only on a read the engine actually answered.
    for (let attempt = 0; attempt < 2 && runtime.statusRead === "timed_out"; attempt += 1) {
      yield* sleep(pollIntervalMs)
      runtime = observe(yield* read)
      if (now() >= deadline) return timedOut()
    }
    // The held model was planned from a Default context the user has since
    // changed. Only a requester preparing a NEW run asks about this: a run
    // binds the window it reads here for its whole life, so this is the one
    // boundary at which the new value may reach a model that is already
    // loaded. The engine re-takes the decision under its switch gate and keeps
    // a busy model as it is, so asking can never end someone else's turn.
    const replanStale = input.replanIfStale === true &&
      isCodevalancheLocalEngineModelReady(runtime, input.modelTag) && runtime.planInputsCurrent === false
    if (isCodevalancheLocalEngineModelReady(runtime, input.modelTag) && !replanStale) return readyModelOutcome(runtime)
    if (runtime.statusRead === "unavailable") {
      return {
        ok: false,
        code: "local_engine_unavailable",
        message: `Codevalanche Local AI Engine is not running, so ${input.modelLabel} could not be loaded.`,
      }
    }

    // Observation interruption ends this sequence without asking the native
    // owner to stop or replace its load.
    // Nothing is loading THIS tag yet: start it. This reuses the full
    // start_model lifecycle (compatibility, load guardrails, the RC-1
    // inference-runtime prerequisite with its own self-heal) rather than
    // re-implementing any of it, so a permanent refusal (incompatible model,
    // guardrail, missing runtime pack) is reported with its real reason
    // instead of a generic timeout.
    if (
      runtime.statusRead === "answered" &&
      (replanStale || runtime.tag !== input.modelTag || (runtime.status !== "starting" && runtime.status !== "ready"))
    ) {
      publishAcquisitionProgress(operation, { ...operation.progress, loadRequested: true, elapsedMs: Math.max(0, now() - openedAt) })
      const started = yield* Effect.tryPromise({
        try: () => startModel({ action: "start_model", modelId: input.modelId, ...(replanStale ? { replan: true } : {}) }, deps.runtimeLifecycleDeps),
        catch: (error) => error,
      })
      runtime = observe(started.runtime)
      if (now() >= deadline) return timedOut()
      if (!started.ok && !isCodevalancheLocalEngineModelReady(runtime, input.modelTag) && runtime.status !== "starting") {
        return { ok: false, code: started.error ?? "local_engine_model_start_failed", message: started.message }
      }
    }

    const poll = Effect.gen(function* () {
      if (now() >= deadline) return timedOut()
      if (isCodevalancheLocalEngineModelReady(runtime, input.modelTag)) return readyModelOutcome(runtime)
      if (runtime.status === "error") {
        return {
          ok: false,
          code: runtime.error?.code ?? "local_engine_model_load_failed",
          message: runtime.error?.message ?? `${input.modelLabel} failed to load.`,
        }
      }
      // Only a read the engine PROVABLY did not answer ends the wait. A poll
      // that timed out while the engine is still loading a 27 GB model is the
      // exact case this wait exists for, and calling it "stopped answering"
      // failed the run for a fact nobody had established.
      if (runtime.statusRead === "unavailable") {
        return {
          ok: false,
          code: "local_engine_unavailable",
          message: `Codevalanche Local AI Engine stopped answering while ${input.modelLabel} was loading.`,
        }
      }
      yield* sleep(pollIntervalMs)
      runtime = observe(yield* read)
      return null
    })
    return yield* poll.pipe(
      Effect.repeat({ while: (outcome) => outcome === null }),
      Effect.map((outcome) => outcome ?? timedOut()),
    )
  }).pipe(
    Effect.timeoutOption(timeoutMs),
    Effect.map((outcome) => Option.getOrElse(outcome, timedOut)),
  )
}

/**
 * Resolves once the named model is loaded and ready to answer, or returns a
 * typed refusal — never throws. `modelId` is the full catalog id
 * (`creator-local:qwen3.8:27b`); `modelTag` is the bare engine tag
 * (`qwen3.8:27b`) the runtime snapshot reports.
 *
 * The shipped name for a single-requester acquisition: it joins the same
 * operation every other requester does, and discards the handle.
 */
export async function waitForCodevalancheLocalEngineModelReady(
  input: {
    readonly modelId: string
    readonly modelTag: string
    readonly modelLabel: string
    readonly signal?: AbortSignal
    readonly timeoutMs?: number
    readonly pollIntervalMs?: number
    readonly replanIfStale?: boolean
    /**
     * L2-G: the acquisition's own progress, for a caller with a person waiting
     * on it. The channel existed, but no harness route read it, so the run said
     * "Starting desktop agent" for the whole load.
     */
    readonly onProgress?: (progress: CodevalancheLocalEngineModelAcquisitionProgress) => void
  },
  deps: CodevalancheLocalEngineModelReadyWaitDependencies = {},
): Promise<CodevalancheLocalEngineModelReadyOutcome> {
  return (await acquireCodevalancheLocalEngineModel(input, deps)).outcome
}
