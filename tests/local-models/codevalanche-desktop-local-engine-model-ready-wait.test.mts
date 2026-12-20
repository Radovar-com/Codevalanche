/**
 * worker5, 20260903 — "Run failed 0s".
 *
 * Reproduction: the owner pressed Start on Qwen3.8 27B in Settings, then
 * immediately opened a new conversation and sent a prompt. The run showed
 * "Running desktop agent 7s" then "Run failed 0s" — a near-instant failure
 * with no visible cause. Root cause: `ensureLocalEngineStartedForRun`
 * (app/api/codevalanche-desktop/agent/_externalHarnessRuntime.ts) only proves
 * the CONTROL PLANE (engine-control) is reachable, which answers instantly
 * once the process exists. Nothing checked whether the SPECIFIC model's
 * weights had finished loading into llama-server, so the harness child was
 * spawned and its first request raced the load Settings' own Start button had
 * just kicked off.
 *
 * `waitForCodevalancheLocalEngineModelReady` (codevalancheDesktopLocalEngineModelReadyWait.ts)
 * closes that gap: it polls the engine's OWN `status`/`modelReady` fields
 * (already published by `readCodevalancheDesktopLocalAiRuntimeState`) until
 * the requested tag is ready, starts the model itself if nothing is loading
 * it, and reports the engine's own error/timeout honestly rather than a
 * generic instant failure.
 */

import assert from "node:assert/strict"
import test from "node:test"
import { getEventListeners } from "node:events"

import {
  CODEVALANCHE_LOCAL_ENGINE_MODEL_READY_WAIT_POLL_INTERVAL_MS,
  waitForCodevalancheLocalEngineModelReady,
  acquireCodevalancheLocalEngineModel,
} from "../../lib/desktop/local-models/codevalancheDesktopLocalEngineModelReadyWait.ts"
import {
  CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN,
  CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED,
  normalizeCodevalancheDesktopLocalAiRuntimeState,
  type CodevalancheDesktopLocalAiRuntimeState,
} from "../../lib/desktop/local-models/codevalancheDesktopLocalAiRuntimeLifecycleClient.ts"

function runtime(overrides: Partial<CodevalancheDesktopLocalAiRuntimeState>): CodevalancheDesktopLocalAiRuntimeState {
  return {
    status: "installed_stopped",
    tag: null,
    modelLoaded: false,
    modelReady: false,
    activeRequests: 0,
    generation: 0,
    startedAt: null,
    readyAt: null,
    error: null,
    recoveryReason: null,
    diagnostics: null,
    engineReachable: true,
    // The default is a read the engine ANSWERED: every case below that means
    // "the engine did not answer" says so explicitly, because a read that did
    // not answer and a read that answered "stopped" are different facts.
    statusRead: "answered",
    ...overrides,
  }
}

test("Stop releases a local startup wait while a shared status or model-start request is still pending", async () => {
  for (const phase of ["status", "start"] as const) {
    let release!: () => void
    let entered!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const wasEntered = new Promise<void>(resolve => { entered = resolve })
    const controller = new AbortController()
    const waiting = waitForCodevalancheLocalEngineModelReady({
      modelId: "creator-local:qwen3.8:27b", modelTag: "qwen3.8:27b", modelLabel: "Qwen", signal: controller.signal,
    }, {
      readRuntimeState: async () => {
        if (phase === "status") { entered(); await pending }
        return runtime({})
      },
      startModel: async () => {
        entered(); await pending
        return {ok:true,status:200,action:"start_model",message:"ready",modelId:"creator-local:qwen3.8:27b",error:null,runtime:runtime({status:"ready",modelReady:true,tag:"qwen3.8:27b"})}
      },
    })
    await wasEntered
    controller.abort()
    const outcome = await Promise.race([waiting, new Promise<"still_waiting">((resolve) => setTimeout(() => resolve("still_waiting"), 100))])
    release()
    await waiting
    assert.notEqual(outcome, "still_waiting", `Stop must not wait for the ${phase} request's network timeout`)
    assert.equal(typeof outcome === "object" && !outcome.ok && outcome.code, "local_engine_model_wait_aborted")
  }
})

test("REGRESSION worker5: a model already ready resolves immediately with no start call", async () => {
  let startCalls = 0
  const outcome = await waitForCodevalancheLocalEngineModelReady(
    { modelId: "creator-local:qwen3.8:27b", modelTag: "qwen3.8:27b", modelLabel: "Qwen3.8 27B" },
    {
      readRuntimeState: async () => runtime({ status: "ready", tag: "qwen3.8:27b", modelReady: true, modelLoaded: true }),
      startModel: async () => {
        startCalls += 1
        throw new Error("must not be called")
      },
    },
  )
  assert.equal(outcome.ok, true)
  assert.equal(startCalls, 0)
})

test("REGRESSION worker5: a stopped model is STARTED, then waited on through starting -> ready", async () => {
  const snapshots: CodevalancheDesktopLocalAiRuntimeState[] = [
    runtime({ status: "installed_stopped", tag: null }),
    runtime({ status: "starting", tag: "qwen3.8:27b" }),
    runtime({ status: "starting", tag: "qwen3.8:27b" }),
    runtime({ status: "ready", tag: "qwen3.8:27b", modelReady: true, modelLoaded: true }),
  ]
  let readCount = 0
  const sleeps: number[] = []
  let startCalls = 0
  const outcome = await waitForCodevalancheLocalEngineModelReady(
    { modelId: "creator-local:qwen3.8:27b", modelTag: "qwen3.8:27b", modelLabel: "Qwen3.8 27B" },
    {
      readRuntimeState: async () => {
        const snap = snapshots[Math.min(readCount, snapshots.length - 1)]!
        readCount += 1
        return snap
      },
      startModel: async (action) => {
        startCalls += 1
        assert.equal(action.action, "start_model")
        assert.equal(action.modelId, "creator-local:qwen3.8:27b")
        return { ok: true, status: 200, action: "start_model", message: "starting", modelId: action.modelId ?? null, error: null, runtime: snapshots[1]! }
      },
      sleep: async (ms) => { sleeps.push(ms) },
    },
  )
  assert.equal(outcome.ok, true)
  assert.equal(startCalls, 1, "a stopped model must be started exactly once")
  assert.ok(sleeps.length >= 1, "the wait must poll rather than fail instantly")
  assert.ok(sleeps.every((ms) => ms === CODEVALANCHE_LOCAL_ENGINE_MODEL_READY_WAIT_POLL_INTERVAL_MS))
})

test("REGRESSION worker5: a model already starting for the right tag is NOT restarted", async () => {
  let readCount = 0
  const outcome = await waitForCodevalancheLocalEngineModelReady(
    { modelId: "creator-local:qwen3.8:27b", modelTag: "qwen3.8:27b", modelLabel: "Qwen3.8 27B" },
    {
      readRuntimeState: async () => {
        readCount += 1
        return readCount === 1
          ? runtime({ status: "starting", tag: "qwen3.8:27b" })
          : runtime({ status: "ready", tag: "qwen3.8:27b", modelReady: true, modelLoaded: true })
      },
      startModel: async () => { throw new Error("must not restart an already-loading model") },
      sleep: async () => {},
      now: (() => { let t = 0; return () => { t += 1; return t } })(),
    },
  )
  assert.equal(outcome.ok, true)
})

test("REGRESSION worker5: a permanent start refusal (guardrail/compatibility) is reported, not retried into a timeout", async () => {
  const outcome = await waitForCodevalancheLocalEngineModelReady(
    { modelId: "creator-local:qwen3.8:27b", modelTag: "qwen3.8:27b", modelLabel: "Qwen3.8 27B" },
    {
      readRuntimeState: async () => runtime({ status: "installed_stopped", tag: null }),
      startModel: async () => ({
        ok: false,
        status: 409,
        action: "start_model",
        message: "Qwen3.8 27B exceeds this PC's loading guardrail.",
        modelId: "creator-local:qwen3.8:27b",
        error: "codevalanche_local_model_guardrail_refused",
        runtime: runtime({ status: "installed_stopped", tag: null }),
      }),
    },
  )
  assert.equal(outcome.ok, false)
  assert.equal(outcome.ok ? null : outcome.code, "codevalanche_local_model_guardrail_refused")
  assert.match(outcome.ok ? "" : outcome.message, /guardrail/)
})

test("REGRESSION worker5: an engine-reported load error ends the wait with the real reason", async () => {
  let readCount = 0
  const outcome = await waitForCodevalancheLocalEngineModelReady(
    { modelId: "creator-local:qwen3.8:27b", modelTag: "qwen3.8:27b", modelLabel: "Qwen3.8 27B" },
    {
      readRuntimeState: async () => {
        readCount += 1
        return readCount === 1
          ? runtime({ status: "installed_stopped", tag: null })
          : runtime({
              status: "error",
              tag: "qwen3.8:27b",
              error: { code: "codevalanche_out_of_memory", message: "the model could not fit in available memory" },
            })
      },
      startModel: async (_action, deps) => {
        void deps
        return { ok: true, status: 200, action: "start_model", message: "starting", modelId: "creator-local:qwen3.8:27b", error: null, runtime: runtime({ status: "starting", tag: "qwen3.8:27b" }) }
      },
      sleep: async () => {},
    },
  )
  assert.equal(outcome.ok, false)
  assert.equal(outcome.ok ? null : outcome.code, "codevalanche_out_of_memory")
})

test("REGRESSION worker5: the wait times out with an honest message rather than hanging forever", async () => {
  const outcome = await waitForCodevalancheLocalEngineModelReady(
    { modelId: "creator-local:qwen3.8:27b", modelTag: "qwen3.8:27b", modelLabel: "Qwen3.8 27B", timeoutMs: 5_000, pollIntervalMs: 1_000 },
    {
      readRuntimeState: async () => runtime({ status: "starting", tag: "qwen3.8:27b" }),
      startModel: async () => ({ ok: true, status: 200, action: "start_model", message: "starting", modelId: "creator-local:qwen3.8:27b", error: null, runtime: runtime({ status: "starting", tag: "qwen3.8:27b" }) }),
      sleep: async () => {},
      now: (() => {
        let t = 0
        return () => { t += 1_100; return t }
      })(),
    },
  )
  assert.equal(outcome.ok, false)
  assert.equal(outcome.ok ? null : outcome.code, "local_engine_model_load_timeout")
})

test("REGRESSION worker5: an abort signal stops the wait promptly instead of running out the timeout", async () => {
  const controller = new AbortController()
  let reads = 0
  const promise = waitForCodevalancheLocalEngineModelReady(
    { modelId: "creator-local:qwen3.8:27b", modelTag: "qwen3.8:27b", modelLabel: "Qwen3.8 27B", signal: controller.signal },
    {
      readRuntimeState: async () => {
        reads += 1
        if (reads === 1) return runtime({ status: "starting", tag: "qwen3.8:27b" })
        return runtime({ status: "starting", tag: "qwen3.8:27b" })
      },
      startModel: async () => ({ ok: true, status: 200, action: "start_model", message: "starting", modelId: "creator-local:qwen3.8:27b", error: null, runtime: runtime({ status: "starting", tag: "qwen3.8:27b" }) }),
      sleep: async () => { controller.abort() },
    },
  )
  const outcome = await promise
  assert.equal(outcome.ok, false)
  assert.equal(outcome.ok ? null : outcome.code, "local_engine_model_wait_aborted")
})

test("REGRESSION worker5: an unreachable engine refuses immediately rather than polling a dead process", async () => {
  const outcome = await waitForCodevalancheLocalEngineModelReady(
    { modelId: "creator-local:qwen3.8:27b", modelTag: "qwen3.8:27b", modelLabel: "Qwen3.8 27B" },
    {
      readRuntimeState: async () =>
        runtime({ status: "installed_stopped", tag: null, engineReachable: false, statusRead: "unavailable" }),
      startModel: async () => { throw new Error("must not try to start a model on an unreachable engine") },
    },
  )
  assert.equal(outcome.ok, false)
})

/* ---------------------------------------------------------------- D1, 14.1
 *
 * The other half of the same defect. While the engine held its runtime mutex
 * across a model load, `/api/runtime/status` could not answer, this client's
 * 4 s timeout fired, and the catch projected the STOPPED constant — so a load
 * in progress was shown as a dead engine and the run was failed for it. The
 * engine side is repaired in
 * desktop/native/rust/engine-host/codevalanche-engine-control/src/runtime.rs;
 * these cases pin the client's half: a read that timed out is a THIRD state,
 * and nobody may read it as "stopped".
 */

test("D1 14.1: a status read that timed out is not a stopped engine", () => {
  assert.equal(CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN.status, "unknown")
  assert.equal(CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN.statusRead, "timed_out")
  assert.notEqual(CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN.status, "installed_stopped")
  assert.equal(CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN.engineReachable, true)
  // Nothing is claimed about the model either way.
  assert.equal(CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN.modelReady, false)
  assert.equal(CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN.tag, null)

  // The engine answering "stopped" is a different fact, and keeps saying so.
  assert.equal(CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED.status, "installed_stopped")
  assert.equal(CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED.statusRead, "unavailable")

  // A snapshot the engine answered carries that fact with it.
  const answered = normalizeCodevalancheDesktopLocalAiRuntimeState(
    { status: "starting", tag: "qwen3.8:27b", modelLoaded: false, modelReady: false },
    true,
  )
  assert.equal(answered.statusRead, "answered")
  assert.equal(answered.status, "starting")
})

test("D1 14.1: a poll that times out while a model is loading does not fail the run", async () => {
  const snapshots: CodevalancheDesktopLocalAiRuntimeState[] = [
    runtime({ status: "starting", tag: "qwen3.8:27b" }),
    // The engine is busy loading 27 GB and this poll ran out of time. Under the
    // old projection this was `installed_stopped` with `engineReachable:false`,
    // and the wait ended with "the engine stopped answering" — about an engine
    // that was doing exactly what it was asked to do.
    CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN,
    CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN,
    runtime({ status: "ready", tag: "qwen3.8:27b", modelReady: true, modelLoaded: true }),
  ]
  let readCount = 0
  let startCalls = 0
  const outcome = await waitForCodevalancheLocalEngineModelReady(
    { modelId: "creator-local:qwen3.8:27b", modelTag: "qwen3.8:27b", modelLabel: "Qwen3.8 27B" },
    {
      readRuntimeState: async () => snapshots[Math.min(readCount++, snapshots.length - 1)]!,
      startModel: async () => {
        startCalls += 1
        throw new Error("a model already starting must not be started again")
      },
      sleep: async () => {},
      now: () => 0,
    },
  )
  assert.equal(outcome.ok, true, outcome.ok ? "" : `${outcome.code}: ${outcome.message}`)
  assert.equal(startCalls, 0)
})

test("D1 14.1: an unanswered FIRST read starts nothing and waits instead", async () => {
  const snapshots: CodevalancheDesktopLocalAiRuntimeState[] = [
    CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN,
    CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN,
    // The read finally lands: somebody else's Start is already loading this tag.
    runtime({ status: "starting", tag: "qwen3.8:27b" }),
    runtime({ status: "ready", tag: "qwen3.8:27b", modelReady: true, modelLoaded: true }),
  ]
  let readCount = 0
  let startCalls = 0
  const outcome = await waitForCodevalancheLocalEngineModelReady(
    { modelId: "creator-local:qwen3.8:27b", modelTag: "qwen3.8:27b", modelLabel: "Qwen3.8 27B" },
    {
      readRuntimeState: async () => snapshots[Math.min(readCount++, snapshots.length - 1)]!,
      startModel: async () => {
        startCalls += 1
        throw new Error("a read that never answered is not evidence that nothing is loading")
      },
      sleep: async () => {},
      now: () => 0,
    },
  )
  assert.equal(outcome.ok, true, outcome.ok ? "" : `${outcome.code}: ${outcome.message}`)
  assert.equal(startCalls, 0, "an unanswered read must not be the basis for a second load")
})

test("D1 14.1: an engine that PROVABLY did not answer still ends the wait at once", async () => {
  let reads = 0
  const outcome = await waitForCodevalancheLocalEngineModelReady(
    { modelId: "creator-local:qwen3.8:27b", modelTag: "qwen3.8:27b", modelLabel: "Qwen3.8 27B" },
    {
      readRuntimeState: async () => {
        reads += 1
        return runtime({ status: "starting", tag: "qwen3.8:27b", engineReachable: false, statusRead: "unavailable" })
      },
      startModel: async () => { throw new Error("must not start a model on an engine that is not there") },
      sleep: async () => {},
      now: () => 0,
    },
  )
  assert.equal(outcome.ok, false)
  assert.equal(outcome.ok ? null : outcome.code, "local_engine_unavailable")
  assert.equal(reads, 1, "a proven-unreachable engine is not polled")
})

// B9: observation leases and deadlines do not acquire native engine ownership.
async function flushModelReadyMicrotasks(): Promise<void> {
  for (let index = 0; index < 50; index += 1) await Promise.resolve()
}

test("B9 the poll deadline bounds a hung status read without stopping the engine-owned load", async (context) => {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 })
  let completeRead!: (value: CodevalancheDesktopLocalAiRuntimeState) => void
  const pending = new Promise<CodevalancheDesktopLocalAiRuntimeState>((resolve) => { completeRead = resolve })
  let reads = 0
  let starts = 0
  let outcome: Awaited<ReturnType<typeof waitForCodevalancheLocalEngineModelReady>> | undefined
  const running = waitForCodevalancheLocalEngineModelReady({ modelId: "creator-local:b9", modelTag: "b9", modelLabel: "B9 model", timeoutMs: 100, pollIntervalMs: 10 }, {
    readRuntimeState: async () => ++reads === 1 ? runtime({ status: "starting", tag: "b9", generation: 7 }) : pending,
    startModel: async () => { starts += 1; throw new Error("native load already owned") },
  }).then((result) => { outcome = result; return result })
  await flushModelReadyMicrotasks()
  context.mock.timers.tick(10)
  await flushModelReadyMicrotasks()
  assert.equal(reads, 2)
  context.mock.timers.tick(89)
  await flushModelReadyMicrotasks()
  assert.equal(outcome, undefined)
  context.mock.timers.tick(1)
  await flushModelReadyMicrotasks()
  const deadlineOutcome = outcome
  completeRead(runtime({ status: "ready", tag: "b9", generation: 7, modelReady: true }))
  await running
  assert.deepEqual(deadlineOutcome, { ok: false, code: "local_engine_model_load_timeout", message: "B9 model did not finish loading within 0s." })
  assert.equal(starts, 0)
})

test("B9 the last observer releases its production poll timer and leaves the native load running", async (context) => {
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>()
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  context.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    let timer!: ReturnType<typeof setTimeout>
    timer = originalSetTimeout(() => { pendingTimers.delete(timer); callback(...args) }, ms)
    pendingTimers.add(timer)
    return timer
  }) as typeof setTimeout)
  context.mock.method(globalThis, "clearTimeout", ((timer: ReturnType<typeof setTimeout>) => {
    pendingTimers.delete(timer)
    originalClearTimeout(timer)
  }) as typeof clearTimeout)
  const controller = new AbortController()
  let reads = 0
  let starts = 0
  const running = waitForCodevalancheLocalEngineModelReady({ modelId: "creator-local:b9-timer", modelTag: "b9-timer", modelLabel: "B9 timer", signal: controller.signal, timeoutMs: 10000, pollIntervalMs: 1000 }, {
    readRuntimeState: async () => { reads += 1; return runtime({ status: "starting", tag: "b9-timer", generation: 9 }) },
    startModel: async () => { starts += 1; throw new Error("already loading") },
  })
  await flushModelReadyMicrotasks()
  assert.ok(pendingTimers.size > 0, "the real production polling path has a timer")
  controller.abort()
  const outcome = await running
  await flushModelReadyMicrotasks()
  const remainingTimers = pendingTimers.size
  for (const timer of pendingTimers) originalClearTimeout(timer)
  assert.equal(remainingTimers, 0, "abandoning the last observer releases only observation timers")
  assert.equal(outcome.ok ? null : outcome.code, "local_engine_model_wait_aborted")
  assert.equal(starts, 0)
  assert.equal(reads, 1)
})

test("B9 scoped requesters admit synchronously, share identity, and release only their own progress leases", async () => {
  let finishRead!: (value: CodevalancheDesktopLocalAiRuntimeState) => void
  const pending = new Promise<CodevalancheDesktopLocalAiRuntimeState>((resolve) => { finishRead = resolve })
  let reads = 0
  let starts = 0
  const deps = { readRuntimeState: () => { reads += 1; return pending }, startModel: async () => { starts += 1; throw new Error("ready fixture must not start") } }
  const controller = new AbortController()
  const firstProgress: any[] = []
  const secondProgress: any[] = []
  const model = { modelId: "creator-local:b9-lease", modelTag: "b9-lease", modelLabel: "B9 lease" }
  const first = acquireCodevalancheLocalEngineModel({ ...model, signal: controller.signal, onProgress: (progress) => firstProgress.push(progress) }, deps)
  const second = acquireCodevalancheLocalEngineModel({ ...model, onProgress: (progress) => secondProgress.push(progress) }, deps)
  const registry = (globalThis as any).__codevalancheLocalEngineModelAcquisitions as Map<string, any>
  const [key, operation] = [...registry].find(([key]) => key.endsWith("::b9-lease"))!
  assert.equal(reads, 1, "no await or deferred runtime entry may separate same-tick admission")
  assert.equal(operation.requesters, 2)
  assert.equal(operation.listeners.size, 2)
  assert.equal(firstProgress[0].operationId, secondProgress[0].operationId)
  controller.abort()
  const abandoned = await first
  assert.equal(abandoned.outcome.ok ? null : abandoned.outcome.code, "local_engine_model_wait_aborted")
  assert.equal(operation.requesters, 1)
  assert.equal(operation.listeners.size, 1)
  assert.equal(operation.abandoned.signal.aborted, false, "one requester leaving cannot abandon shared observation")
  assert.equal(getEventListeners(controller.signal, "abort").length, 0)
  const abandonedProgressCount = firstProgress.length
  finishRead(runtime({ status: "ready", tag: model.modelTag, generation: 12, modelReady: true, contextWindowTokens: 8192 }))
  const kept = await second
  assert.equal(kept.operationId, abandoned.operationId)
  assert.deepEqual(kept.outcome, { ok: true, contextWindowTokens: 8192 })
  assert.equal(firstProgress.length, abandonedProgressCount)
  assert.equal(secondProgress.at(-1).engineGeneration, 12)
  assert.equal(operation.requesters, 0)
  assert.equal(operation.listeners.size, 0)
  assert.equal(registry.has(key), false)
  assert.equal(starts, 0)
})

test("B9 a progress callback may abandon during scoped admission without leaking a requester or starting native work", async () => {
  const controller = new AbortController()
  let starts = 0
  const result = await acquireCodevalancheLocalEngineModel({ modelId: "creator-local:b9-callback", modelTag: "b9-callback", modelLabel: "B9 callback", signal: controller.signal, onProgress: () => { controller.abort() } }, {
    readRuntimeState: async () => runtime({}),
    startModel: async () => { starts += 1; throw new Error("abandoned callback must not start") },
  })
  assert.equal(result.outcome.ok ? null : result.outcome.code, "local_engine_model_wait_aborted")
  await flushModelReadyMicrotasks()
  assert.equal(starts, 0)
  assert.equal(getEventListeners(controller.signal, "abort").length, 0)
  assert.equal([...(globalThis as any).__codevalancheLocalEngineModelAcquisitions.keys()].some((key: string) => key.endsWith("::b9-callback")), false)
})

test("B9 raw read failures keep their original object and throwing progress handlers cannot retain observer resources", async () => {
  const failure = Object.freeze({ kind: "fixture_status_failed", detail: "original object" })
  const waiting = acquireCodevalancheLocalEngineModel({ modelId: "creator-local:b9-failure", modelTag: "b9-failure", modelLabel: "B9 failure", onProgress: () => { throw new Error("requester callback failure") } }, {
    readRuntimeState: async () => { throw failure },
    startModel: async () => { throw new Error("failed read must not start") },
  })
  const registry = (globalThis as any).__codevalancheLocalEngineModelAcquisitions as Map<string, any>
  const operation = [...registry].find(([key]) => key.endsWith("::b9-failure"))![1]
  await assert.rejects(waiting, (error) => error === failure)
  assert.equal(operation.requesters, 0)
  assert.equal(operation.listeners.size, 0)
  assert.equal([...registry.keys()].some((key) => key.endsWith("::b9-failure")), false)
})

test("B9 an abandoned observation finalizer cannot delete a newer operation at the same registry key", async () => {
  let finishRead!: (value: CodevalancheDesktopLocalAiRuntimeState) => void
  const pending = new Promise<CodevalancheDesktopLocalAiRuntimeState>((resolve) => { finishRead = resolve })
  const controller = new AbortController()
  const waiting = acquireCodevalancheLocalEngineModel({ modelId: "creator-local:b9-replaced", modelTag: "b9-replaced", modelLabel: "B9 replaced", signal: controller.signal }, {
    readRuntimeState: () => pending,
    startModel: async () => { throw new Error("abandoned observation must not start") },
  })
  const registry = (globalThis as any).__codevalancheLocalEngineModelAcquisitions as Map<string, any>
  const [key, original] = [...registry].find(([key]) => key.endsWith("::b9-replaced"))!
  const replacement = { ...original, operationId: "b9-newer-owner", requesters: 1, listeners: new Set(), abandoned: new AbortController() }
  registry.set(key, replacement)
  try {
    controller.abort()
    await waiting
    finishRead(runtime({ status: "ready", tag: "b9-replaced", modelReady: true }))
    await flushModelReadyMicrotasks()
    assert.equal(registry.get(key), replacement)
    assert.equal(replacement.requesters, 1)
    assert.equal(replacement.abandoned.signal.aborted, false)
    assert.equal(original.requesters, 0)
    assert.equal(original.listeners.size, 0)
  } finally {
    registry.delete(key)
  }
})
test("B9 an already-abandoned requester opens no observation and calls no engine dependency", async () => {
  const controller = new AbortController()
  controller.abort()
  let reads = 0
  let starts = 0
  const result = await acquireCodevalancheLocalEngineModel({ modelId: "creator-local:b9-preabort", modelTag: "b9-preabort", modelLabel: "B9 preabort", signal: controller.signal }, {
    readRuntimeState: async () => { reads += 1; return runtime({}) },
    startModel: async () => { starts += 1; throw new Error("pre-abandoned requester must not start") },
  })
  assert.equal(result.operationId, "")
  assert.equal(result.outcome.ok ? null : result.outcome.code, "local_engine_model_wait_aborted")
  assert.deepEqual({ reads, starts }, { reads: 0, starts: 0 })
  assert.equal([...(globalThis as any).__codevalancheLocalEngineModelAcquisitions.keys()].some((key: string) => key.endsWith("::b9-preabort")), false)
})

test("B9 the total wait budget expires without taking native startup ownership", async (context) => {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 })
  let finishStart!: (value: any) => void
  const pending = new Promise<any>((resolve) => { finishStart = resolve })
  let starts = 0
  const waiting = waitForCodevalancheLocalEngineModelReady({ modelId: "creator-local:b9-budget", modelTag: "b9-budget", modelLabel: "B9 budget", timeoutMs: 100, pollIntervalMs: 25 }, {
    readRuntimeState: async () => runtime({}),
    startModel: async () => { starts += 1; return pending },
  })
  await flushModelReadyMicrotasks()
  context.mock.timers.tick(100)
  await flushModelReadyMicrotasks()
  const outcome = await waiting
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.equal(outcome.code, "local_engine_model_load_timeout")
  assert.equal(starts, 1)
  finishStart({ ok: true, status: 200, action: "start_model", message: "starting", modelId: "creator-local:b9-budget", error: null, runtime: runtime({ status: "starting", tag: "b9-budget", generation: 15 }) })
  await flushModelReadyMicrotasks()
  assert.equal(starts, 1)
})

test("B9 a new observer joins the resident native flight after everyone leaves without stopping or restarting it", async () => {
  const controller = new AbortController()
  let finishNative!: () => void
  let enteredNative!: () => void
  const pending = new Promise<void>((resolve) => { finishNative = resolve })
  const entered = new Promise<void>((resolve) => { enteredNative = resolve })
  let state = runtime({})
  const actions: string[] = []
  const deps = {
    readRuntimeState: async () => state,
    startModel: async (input: { action: string }) => {
      actions.push(input.action)
      state = runtime({ status: "starting", tag: "b9-native", generation: 17 })
      enteredNative()
      await pending
      state = runtime({ status: "ready", tag: "b9-native", generation: 17, modelReady: true })
      return { ok: true, status: 200, action: "start_model" as const, message: "ready", modelId: "creator-local:b9-native", error: null, runtime: state }
    },
    sleep: async () => { await new Promise((resolve) => setTimeout(resolve, 0)) },
  }
  const model = { modelId: "creator-local:b9-native", modelTag: "b9-native", modelLabel: "B9 native" }
  const abandoned = acquireCodevalancheLocalEngineModel({ ...model, signal: controller.signal }, deps)
  await entered
  controller.abort()
  const first = await abandoned
  const next = acquireCodevalancheLocalEngineModel(model, deps)
  finishNative()
  const second = await next
  assert.equal(first.outcome.ok ? null : first.outcome.code, "local_engine_model_wait_aborted")
  assert.notEqual(second.operationId, first.operationId, "fresh observation must not inherit an abandoned observer scope")
  assert.deepEqual(second.outcome, { ok: true })
  assert.equal(second.progress.engineGeneration, 17)
  assert.deepEqual(actions, ["start_model"], "observation abandonment is neither native stop nor a second native load")
})

test("a run-start replans a ready model whose plan the engine reports stale, and reads the new window", async () => {
  const starts: Array<{ readonly action: string; readonly modelId?: string; readonly replan?: boolean }> = []
  const outcome = await waitForCodevalancheLocalEngineModelReady(
    { modelId: "creator-local:replan-stale", modelTag: "replan-stale", modelLabel: "Replan stale", replanIfStale: true },
    {
      readRuntimeState: async () => runtime({ status: "ready", tag: "replan-stale", modelReady: true, modelLoaded: true, contextWindowTokens: 32768, planInputsCurrent: false }),
      startModel: async (action) => {
        starts.push(action)
        return { ok: true, status: 200, action: "start_model", message: "ready", modelId: action.modelId ?? null, error: null,
          runtime: runtime({ status: "ready", tag: "replan-stale", modelReady: true, modelLoaded: true, contextWindowTokens: 16384, planInputsCurrent: true }) }
      },
      sleep: async () => {},
    },
  )
  assert.deepEqual(starts, [{ action: "start_model", modelId: "creator-local:replan-stale", replan: true }])
  assert.deepEqual(outcome, { ok: true, contextWindowTokens: 16384 })
})

test("a deferred replan (the model is busy) still resolves on the window that is loaded", async () => {
  let starts = 0
  const held = runtime({ status: "ready", tag: "replan-busy", modelReady: true, modelLoaded: true, contextWindowTokens: 32768, planInputsCurrent: false })
  const outcome = await waitForCodevalancheLocalEngineModelReady(
    { modelId: "creator-local:replan-busy", modelTag: "replan-busy", modelLabel: "Replan busy", replanIfStale: true },
    {
      readRuntimeState: async () => held,
      startModel: async () => { starts += 1; return { ok: true, status: 200, action: "start_model", message: "ready", modelId: "creator-local:replan-busy", error: null, runtime: held } },
      sleep: async () => {},
    },
  )
  assert.equal(starts, 1, "asked once; the engine kept the busy model")
  assert.deepEqual(outcome, { ok: true, contextWindowTokens: 32768 })
})

test("a current plan, or a requester that is not a run-start, never sends a replanning start", async () => {
  for (const [replanIfStale, planInputsCurrent, tag] of [[true, true, "replan-current"], [false, false, "replan-plain"], [true, undefined, "replan-unstated"]] as const) {
    const outcome = await waitForCodevalancheLocalEngineModelReady(
      { modelId: `creator-local:${tag}`, modelTag: tag, modelLabel: tag, replanIfStale },
      {
        readRuntimeState: async () => runtime({ status: "ready", tag, modelReady: true, modelLoaded: true, contextWindowTokens: 32768,
          ...(planInputsCurrent === undefined ? {} : { planInputsCurrent }) }),
        startModel: async () => { throw new Error(`${tag}: must not be called`) },
      },
    )
    assert.deepEqual(outcome, { ok: true, contextWindowTokens: 32768 }, tag)
  }
})
