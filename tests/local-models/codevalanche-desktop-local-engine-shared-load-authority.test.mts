import assert from "node:assert/strict"
import test from "node:test"

import {
  normalizeCodevalancheDesktopLocalAiRuntimeState,
  type CodevalancheDesktopLocalAiRuntimeState,
  type CodevalancheDesktopLocalAiRuntimeStatusRead,
} from "../../lib/desktop/local-models/codevalancheDesktopLocalAiRuntimeLifecycleClient.ts"
import {
  waitForCodevalancheLocalEngineModelReady,
} from "../../lib/desktop/local-models/codevalancheDesktopLocalEngineModelReadyWait.ts"
import type {
  CodevalancheDesktopLocalAiRuntimeLifecycleResult,
} from "../../lib/desktop/local-models/codevalancheDesktopLocalAiRouteRuntimeLifecycle.ts"
import { describeCodexLocalContextRefusal } from "../../lib/desktop/codexCliLocalContextBudget.ts"

/**
 * MANDAT-CODEVALANCHE-20260913 section 13.4, local-models half, lot D14.
 *
 * TESTS ONLY. The mechanism under test is lot D1's — the runtime lifecycle
 * client's three-way `statusRead`, the model-ready wait built on it, and the
 * engine-owned load the Rust supervisor already proves in
 * `runtime.rs::two_requesters_share_one_load_and_one_giving_up_leaves_it_ready`.
 * What is checked here is the TypeScript half of the same four facts: a second
 * requester joins the load instead of starting another, abandoning one wait
 * leaves the shared load alone, a snapshot for the PREVIOUS model can never
 * satisfy a wait for the new one, and the four ways a local run can fail stay
 * four distinguishable answers. Nothing in the crate is modified from here.
 */

const MODEL_A = { id: "creator-local:model-a", tag: "model-a", label: "Model A" }
const MODEL_B = { id: "creator-local:model-b", tag: "model-b", label: "Model B" }

type EngineState = {
  status: "installed_stopped" | "starting" | "ready" | "error"
  tag: string | null
  error?: { code: string; message: string } | null
  generation?: number
}

/**
 * The engine as the OWNER of the load: it records every start it is asked for,
 * and every stop. The wait under test is only a client of it.
 */
class FakeLocalEngine {
  state: EngineState = { status: "installed_stopped", tag: null, generation: 1 }
  readonly starts: string[] = []
  readonly stops: string[] = []
  statusRead: CodevalancheDesktopLocalAiRuntimeStatusRead = "answered"
  /** Refusal the next start must answer with, instead of loading. */
  refuseStartWith: { error: string; message: string } | null = null

  read = async (): Promise<CodevalancheDesktopLocalAiRuntimeState> => {
    if (this.statusRead !== "answered") {
      return normalizeCodevalancheDesktopLocalAiRuntimeState(
        null,
        this.statusRead === "timed_out",
        this.statusRead,
      )
    }
    return normalizeCodevalancheDesktopLocalAiRuntimeState({
      status: this.state.status,
      tag: this.state.tag,
      modelLoaded: this.state.status === "ready",
      modelReady: this.state.status === "ready",
      activeRequests: 0,
      generation: this.state.generation ?? 1,
      error: this.state.error ?? null,
    }, true, "answered")
  }

  start = async (input: { action: string; modelId?: string }): Promise<CodevalancheDesktopLocalAiRuntimeLifecycleResult> => {
    this.starts.push(String(input.modelId))
    if (this.refuseStartWith) {
      const refusal = this.refuseStartWith
      return {
        ok: false,
        status: 409,
        action: "start_model",
        message: refusal.message,
        modelId: input.modelId ?? null,
        error: refusal.error,
        runtime: await this.read(),
      }
    }
    // One owner, one load: asking for a new tag replaces what is held and
    // advances the generation, exactly as the supervisor does.
    const tag = String(input.modelId).split(":").slice(1).join(":")
    this.state = { status: "starting", tag, generation: (this.state.generation ?? 1) + 1 }
    return {
      ok: true,
      status: 200,
      action: "start_model",
      message: "starting",
      modelId: input.modelId ?? null,
      error: null,
      runtime: await this.read(),
    }
  }

  becomeReady(tag: string) {
    this.state = { ...this.state, status: "ready", tag }
  }

  fail(code: string, message: string) {
    this.state = { ...this.state, status: "error", error: { code, message } }
  }
}

// The poll interval is collapsed to a macrotask tick: the wait keeps its real
// loop, and the test still controls when the engine changes state.
const noSleep = () => new Promise<void>((resolve) => { setTimeout(resolve, 0) })

function waitFor(engine: FakeLocalEngine, model: typeof MODEL_A, signal?: AbortSignal) {
  return waitForCodevalancheLocalEngineModelReady(
    { modelId: model.id, modelTag: model.tag, modelLabel: model.label, ...(signal ? { signal } : {}) },
    { readRuntimeState: engine.read, startModel: engine.start as never, sleep: noSleep },
  )
}

/** Lets the pending waits run until the predicate holds, or gives up. */
async function until(predicate: () => boolean, label: string) {
  for (let attempt = 0; attempt < 200 && !predicate(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  assert.equal(predicate(), true, `timed out waiting for: ${label}`)
}

test("two requesters for the same model share one load", async () => {
  const engine = new FakeLocalEngine()
  const first = waitFor(engine, MODEL_A)
  await until(() => engine.starts.length === 1, "the first requester to ask the engine for the load")

  const second = waitFor(engine, MODEL_A)
  await until(() => engine.state.status === "starting", "the shared load to be in progress")
  engine.becomeReady(MODEL_A.tag)

  assert.deepEqual(await first, { ok: true })
  assert.deepEqual(await second, { ok: true })
  assert.deepEqual(
    engine.starts,
    [MODEL_A.id],
    "the second requester started a SECOND load of a model that was already loading",
  )
})

test("one requester giving up does not disturb the load the other is waiting on", async () => {
  const engine = new FakeLocalEngine()
  const abandoning = new AbortController()
  const abandoned = waitFor(engine, MODEL_A, abandoning.signal)
  await until(() => engine.starts.length === 1, "the shared load to start")
  const kept = waitFor(engine, MODEL_A)

  abandoning.abort()
  const abandonedOutcome = await abandoned
  assert.equal(abandonedOutcome.ok, false)
  assert.equal(
    (abandonedOutcome as { code: string }).code,
    "local_engine_model_wait_aborted",
    "abandoning a wait must be its own typed outcome, not a load failure",
  )
  assert.deepEqual(engine.stops, [], "abandoning one wait stopped the engine the other requester depends on")
  assert.equal(engine.starts.length, 1, "abandoning one wait caused a reload")

  engine.becomeReady(MODEL_A.tag)
  assert.deepEqual(await kept, { ok: true }, "the surviving requester lost the load it was waiting on")
})

test("a snapshot for the previously held model can never publish readiness for the new one", async () => {
  const engine = new FakeLocalEngine()
  // The engine is holding model A, fully ready, when model B is requested.
  engine.state = { status: "ready", tag: MODEL_A.tag, generation: 4 }
  const waiting = waitFor(engine, MODEL_B)
  await until(() => engine.starts.length === 1, "model B to be requested from the engine")
  assert.deepEqual(engine.starts, [MODEL_B.id])

  // A stale reading of the OLD model, still ready, arrives mid-wait.
  engine.state = { status: "ready", tag: MODEL_A.tag, generation: 4 }
  await new Promise((resolve) => setTimeout(resolve, 0))
  let settled = false
  void waiting.then(() => { settled = true })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(settled, false, "a ready snapshot for the OLD model satisfied the wait for the new one")

  engine.becomeReady(MODEL_B.tag)
  assert.deepEqual(await waiting, { ok: true })
})

test("a model that is held but not yet answering is not ready", async () => {
  const engine = new FakeLocalEngine()
  // Right tag, right status, but the engine has not published readiness.
  const notReady = normalizeCodevalancheDesktopLocalAiRuntimeState({
    status: "ready",
    tag: MODEL_A.tag,
    modelLoaded: true,
    modelReady: false,
  }, true, "answered")
  assert.equal(notReady.modelReady, false)
  // And a snapshot nobody could fetch never carries readiness forward.
  const unreachable = normalizeCodevalancheDesktopLocalAiRuntimeState({
    status: "ready",
    tag: MODEL_A.tag,
    modelLoaded: true,
    modelReady: true,
  }, false, "unavailable")
  assert.equal(unreachable.modelReady, false, "readiness outlived the reachability of the process that publishes it")
  assert.equal(engine.starts.length, 0)
})

test("backend error, timeout, missing capability and context limit are four distinguishable answers", async () => {
  // 1. The backend failed while loading: the engine's own code is reported.
  const failing = new FakeLocalEngine()
  const failingWait = waitFor(failing, MODEL_A)
  await until(() => failing.starts.length === 1, "the load to start")
  failing.fail("local_engine_backend_failed", "llama-server exited while loading Model A.")
  const backendError = await failingWait
  assert.equal(backendError.ok, false)
  assert.equal((backendError as { code: string }).code, "local_engine_backend_failed")

  // 2. The load never finished inside the budget: a timeout, not a failure.
  const slow = new FakeLocalEngine()
  let clock = 0
  const timedOut = await waitForCodevalancheLocalEngineModelReady(
    { modelId: MODEL_A.id, modelTag: MODEL_A.tag, modelLabel: MODEL_A.label, timeoutMs: 5_000, pollIntervalMs: 1 },
    {
      readRuntimeState: slow.read,
      startModel: slow.start as never,
      sleep: noSleep,
      // The load is still running; only OUR budget ran out.
      now: () => { clock += 1_000; return clock },
    },
  )
  assert.equal(timedOut.ok, false)
  assert.equal((timedOut as { code: string }).code, "local_engine_model_load_timeout")
  assert.equal(slow.state.status, "starting", "a wait that timed out must leave the engine's load alone")

  // 3. A capability the build does not have: refused with its own reason,
  //    not retried into a timeout.
  const incapable = new FakeLocalEngine()
  incapable.refuseStartWith = {
    error: "local_engine_inference_runtime_missing",
    message: "The inference runtime pack for this model is not installed.",
  }
  const missingCapability = await waitFor(incapable, MODEL_A)
  assert.equal(missingCapability.ok, false)
  assert.equal((missingCapability as { code: string }).code, "local_engine_inference_runtime_missing")
  assert.equal(incapable.starts.length, 1, "a permanently refused start was retried")

  // 4. The model loaded fine; the prompt does not fit the window it loaded with.
  const contextRefusal = describeCodexLocalContextRefusal({
    effectiveWindowTokens: 8_192,
    maxWindowTokens: 8_192,
    displayPrompt: "build the thing",
    modelLabel: MODEL_A.label,
  })
  assert.equal(contextRefusal?.code, "local_engine_context_too_small_for_codex")

  const codes = [
    (backendError as { code: string }).code,
    (timedOut as { code: string }).code,
    (missingCapability as { code: string }).code,
    String(contextRefusal?.code),
  ]
  assert.equal(new Set(codes).size, 4, `the four outcomes collapsed into fewer codes: ${codes.join(", ")}`)
})

test("an engine that is provably not answering is not the same answer as a read that ran out of time", async () => {
  // Provably unreachable: the wait ends, and says so.
  const unreachable = new FakeLocalEngine()
  unreachable.statusRead = "unavailable"
  const refused = await waitFor(unreachable, MODEL_A)
  assert.equal(refused.ok, false)
  assert.equal((refused as { code: string }).code, "local_engine_unavailable")
  assert.deepEqual(unreachable.starts, [], "a start was sent to an engine known not to be answering")

  // Our own clock ran out: nothing is known, so the read is taken again and
  // the load that was in progress is still found.
  const slowReader = new FakeLocalEngine()
  slowReader.statusRead = "timed_out"
  const waiting = waitFor(slowReader, MODEL_A)
  await new Promise((resolve) => setTimeout(resolve, 0))
  slowReader.statusRead = "answered"
  slowReader.state = { status: "ready", tag: MODEL_A.tag, generation: 2 }
  assert.deepEqual(await waiting, { ok: true }, "a status read that merely timed out was treated as a dead engine")
  assert.deepEqual(slowReader.starts, [], "a timed-out read caused a start of a model that was already ready")
})
