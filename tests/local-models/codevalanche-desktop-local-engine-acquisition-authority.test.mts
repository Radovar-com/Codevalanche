import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test from "node:test"

import {
  normalizeCodevalancheDesktopLocalAiRuntimeState,
  type CodevalancheDesktopLocalAiRuntimeState,
  type CodevalancheDesktopLocalAiRuntimeStatusRead,
} from "../../lib/desktop/local-models/codevalancheDesktopLocalAiRuntimeLifecycleClient.ts"
import {
  waitForCodevalancheLocalEngineModelReady,
  type CodevalancheLocalEngineModelAcquisitionProgress,
  type CodevalancheLocalEngineModelReadyWaitDependencies,
} from "../../lib/desktop/local-models/codevalancheDesktopLocalEngineModelReadyWait.ts"
import type {
  CodevalancheDesktopLocalAiRuntimeLifecycleResult,
} from "../../lib/desktop/local-models/codevalancheDesktopLocalAiRouteRuntimeLifecycle.ts"
import { createCodevalancheDesktopDeepseekHarnessExternalAgentProvider } from "../../lib/desktop/deepseekHarnessExternalAgentProvider.ts"
import { CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

/**
 * MANDAT-CODEVALANCHE-20260913 §13.2 ("Achiziția unui model local"), §13.3 and
 * §20.4, registry item H06 — lot W3-H06-H11.
 *
 * D1 gave the ENGINE one owner for the load (`runtime.rs`: begin/wait/commit,
 * the handshake outside the mutex, a generation that fences a late startup
 * line). D14 pinned the TypeScript half of four facts about the wait built on
 * it. What neither closed is the thing the mandate names: the ACQUISITION is
 * still assembled per caller in TypeScript.
 *
 *   - Two requesters that arrive in the SAME tick each read "nothing is
 *     loading this tag" and each send their own `start_model`. D14's shared
 *     load case sequences the second requester after the first has already
 *     moved the engine to `starting`, which is the easy half.
 *   - There is no operation identity on the TypeScript side at all: no handle a
 *     second requester can join, and no progress anyone can observe — the
 *     reference (`ModelNamespace.getOrLoad`) carries both on one channel.
 *   - The DeepSeek Harness route resolves the loopback grant and SPAWNS. It
 *     never waits for the weights, so it still has the "Run failed 0s" defect
 *     the Claude and Codex routes fixed on 20260903.
 */

const MODEL = { id: "creator-local:model-a", tag: "model-a", modelTag: "model-a", label: "Model A" }

test("ready acquisition carries the loaded context observation, not a new memory estimate", async () => {
  const runtime = normalizeCodevalancheDesktopLocalAiRuntimeState({
    status: "ready", tag: MODEL.tag, modelReady: true, modelLoaded: true,
    contextWindowTokens: 32768, kvCacheType: "f16",
  }, true)
  assert.equal(runtime.contextWindowTokens, 32768)
  const result = await waitForCodevalancheLocalEngineModelReady(MODEL, {
    readRuntimeState: async () => runtime,
    startModel: async () => { throw new Error("a ready model must not be started again") },
  })
  assert.deepEqual(result, { ok: true, contextWindowTokens: 32768 })
})

test("unready or unreachable snapshots do not publish a loaded context size", () => {
  for (const [status, reachable] of [["starting", true], ["ready", false]] as const) {
    const runtime = normalizeCodevalancheDesktopLocalAiRuntimeState({
      status, tag: MODEL.tag, modelReady: true, contextWindowTokens: 32768, kvCacheType: "f16",
    }, reachable)
    assert.equal(runtime.contextWindowTokens, null)
    assert.equal(runtime.kvCacheType, null)
  }
})

type EngineState = {
  status: "installed_stopped" | "starting" | "ready" | "error"
  tag: string | null
  error?: { code: string; message: string } | null
  generation?: number
}

/** The engine as the OWNER of the load; the acquisition under test is a client. */
class FakeLocalEngine {
  state: EngineState = { status: "installed_stopped", tag: null, generation: 1 }
  readonly starts: string[] = []
  readonly stops: string[] = []
  statusRead: CodevalancheDesktopLocalAiRuntimeStatusRead = "answered"

  read = async (): Promise<CodevalancheDesktopLocalAiRuntimeState> => {
    if (this.statusRead !== "answered") {
      return normalizeCodevalancheDesktopLocalAiRuntimeState(null, this.statusRead === "timed_out", this.statusRead)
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
}

/** The poll interval collapsed to a macrotask tick; the real loop is kept. */
const noSleep = () => new Promise<void>((resolve) => { setTimeout(resolve, 0) })

function engineSurface(engine: FakeLocalEngine): CodevalancheLocalEngineModelReadyWaitDependencies {
  // ONE dependency object = ONE engine surface. Production callers pass no
  // engine dependencies at all and therefore share the real surface.
  return { readRuntimeState: engine.read, startModel: engine.start as never, sleep: noSleep }
}

async function until(predicate: () => boolean, label: string) {
  for (let attempt = 0; attempt < 300 && !predicate(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  assert.equal(predicate(), true, `timed out waiting for: ${label}`)
}

/**
 * Imported through the module record rather than a static binding: the whole
 * point of the red run is that the behavioural cases below can execute against
 * the shipped code while the new authority does not exist yet.
 */
async function acquireCodevalancheLocalEngineModel(
  ...args: Parameters<typeof import("../../lib/desktop/local-models/codevalancheDesktopLocalEngineModelReadyWait.ts")["acquireCodevalancheLocalEngineModel"]>
) {
  const module = await import("../../lib/desktop/local-models/codevalancheDesktopLocalEngineModelReadyWait.ts")
  return module.acquireCodevalancheLocalEngineModel(...args)
}

test("two requesters arriving together send the engine ONE load, not one each", async () => {
  const engine = new FakeLocalEngine()
  const surface = engineSurface(engine)
  // The shipped wait: each requester reads "nothing is loading this tag" in the
  // same tick and each sends its own `start_model`.
  const first = waitForCodevalancheLocalEngineModelReady(
    { modelId: MODEL.id, modelTag: MODEL.tag, modelLabel: MODEL.label },
    surface,
  )
  const second = waitForCodevalancheLocalEngineModelReady(
    { modelId: MODEL.id, modelTag: MODEL.tag, modelLabel: MODEL.label },
    surface,
  )
  await until(() => engine.state.status === "starting", "the shared load to be in progress")
  engine.becomeReady(MODEL.tag)
  assert.deepEqual(await first, { ok: true })
  assert.deepEqual(await second, { ok: true })
  assert.deepEqual(
    engine.starts,
    [MODEL.id],
    "two concurrent requesters sent the engine two loads of the same model",
  )
})

test("two requesters arriving together share ONE engine load under ONE operation", async () => {
  const engine = new FakeLocalEngine()
  const surface = engineSurface(engine)
  // Same tick: neither has seen the other's start yet. This is the case the
  // sequenced D14 test cannot reach.
  const first = acquireCodevalancheLocalEngineModel({ ...MODEL, modelLabel: MODEL.label, modelId: MODEL.id }, surface)
  const second = acquireCodevalancheLocalEngineModel({ ...MODEL, modelLabel: MODEL.label, modelId: MODEL.id }, surface)

  await until(() => engine.state.status === "starting", "the shared load to be in progress")
  engine.becomeReady(MODEL.tag)

  const firstResult = await first
  const secondResult = await second
  assert.deepEqual(firstResult.outcome, { ok: true })
  assert.deepEqual(secondResult.outcome, { ok: true })
  assert.deepEqual(
    engine.starts,
    [MODEL.id],
    "two concurrent requesters sent the engine two loads of the same model",
  )
  assert.equal(
    firstResult.operationId,
    secondResult.operationId,
    "each requester ran its own acquisition; there is no operation to join",
  )
  assert.ok(firstResult.operationId.length > 0, "an acquisition must have an id")
})

test("the shared operation publishes one progress channel to every requester", async () => {
  const engine = new FakeLocalEngine()
  const surface = engineSurface(engine)
  const firstProgress: CodevalancheLocalEngineModelAcquisitionProgress[] = []
  const secondProgress: CodevalancheLocalEngineModelAcquisitionProgress[] = []
  const first = acquireCodevalancheLocalEngineModel(
    { ...MODEL, modelLabel: MODEL.label, modelId: MODEL.id, onProgress: (p) => firstProgress.push(p) },
    surface,
  )
  const second = acquireCodevalancheLocalEngineModel(
    { ...MODEL, modelLabel: MODEL.label, modelId: MODEL.id, onProgress: (p) => secondProgress.push(p) },
    surface,
  )
  await until(() => engine.state.status === "starting", "the shared load to be in progress")
  engine.becomeReady(MODEL.tag)
  const firstResult = await first
  await second

  assert.ok(firstProgress.length > 0, "the requester saw no progress at all")
  assert.ok(secondProgress.length > 0, "the joining requester saw no progress at all")
  for (const progress of [...firstProgress, ...secondProgress]) {
    assert.equal(progress.operationId, firstResult.operationId, "progress came from a different operation")
    assert.equal(progress.modelTag, MODEL.tag)
  }
  // The engine's own handle travels with the progress: its generation is what
  // fences a late startup line in the supervisor (D1, runtime.rs).
  assert.ok(
    firstProgress.some((progress) => progress.engineGeneration > 0),
    "progress never carried the engine's own operation handle",
  )
  assert.equal(firstProgress.at(-1)?.phase, "ready")
})

test("one requester abandoning the shared operation leaves the load and the other requester alone", async () => {
  const engine = new FakeLocalEngine()
  const surface = engineSurface(engine)
  const abandoning = new AbortController()
  const abandoned = acquireCodevalancheLocalEngineModel(
    { ...MODEL, modelLabel: MODEL.label, modelId: MODEL.id, signal: abandoning.signal },
    surface,
  )
  const kept = acquireCodevalancheLocalEngineModel({ ...MODEL, modelLabel: MODEL.label, modelId: MODEL.id }, surface)
  await until(() => engine.starts.length === 1, "the shared load to start")

  abandoning.abort()
  const abandonedResult = await abandoned
  assert.equal(abandonedResult.outcome.ok, false)
  assert.equal(
    (abandonedResult.outcome as { code: string }).code,
    "local_engine_model_wait_aborted",
    "abandoning a wait must be its own typed outcome, not a load failure",
  )
  assert.deepEqual(engine.stops, [], "abandoning one requester stopped a load another one depends on")
  assert.equal(engine.starts.length, 1, "abandoning one requester caused a reload")

  engine.becomeReady(MODEL.tag)
  const keptResult = await kept
  assert.deepEqual(keptResult.outcome, { ok: true }, "the surviving requester lost the operation it had joined")
  assert.equal(keptResult.operationId, abandonedResult.operationId, "the survivor was moved to a different operation")
})

test("a new requester does not inherit the last requester's abandoned observation", async () => {
  const { acquireCodevalancheLocalEngineModel } = await import("../../lib/desktop/local-models/codevalancheDesktopLocalEngineModelReadyWait.ts")
  const engine = new FakeLocalEngine()
  let releasePoll!: () => void
  let pollWaiting = false
  const surface = {
    ...engineSurface(engine),
    sleep: () => new Promise<void>((resolve) => { pollWaiting = true; releasePoll = resolve }),
  }
  const controller = new AbortController()
  const first = acquireCodevalancheLocalEngineModel(
    { ...MODEL, modelLabel: MODEL.label, modelId: MODEL.id, signal: controller.signal }, surface,
  )
  await until(() => pollWaiting, "the first observation to wait on its next poll")
  controller.abort()
  const abandoned = await first
  assert.equal(abandoned.outcome.ok, false)
  engine.becomeReady(MODEL.tag)
  const next = acquireCodevalancheLocalEngineModel(
    { ...MODEL, modelLabel: MODEL.label, modelId: MODEL.id }, surface,
  )
  releasePoll()
  const result = await next
  assert.deepEqual(result.outcome, { ok: true }, "a fresh requester inherited the previous cancellation")
  assert.deepEqual(engine.starts, [MODEL.id], "joining the resident load must not reload it")
  assert.deepEqual(engine.stops, [])
})

for (const boundary of ["refused", "cancelled", "throws"] as const) {
test(`the DeepSeek Harness does not spawn after model acquisition is ${boundary}`, async () => {
  const acquisitions: { modelTag: string; modelId: string }[] = []
  const spawned: string[] = []
  let registeredController: AbortController | undefined
  let released = 0
  const provider = createCodevalancheDesktopDeepseekHarnessExternalAgentProvider({
    id: "external-agent",
    transport: "worker",
    env: {},
    repoRoot: "C:/repo",
    registerAbortController: (_runId, controller) => {
      registeredController = controller
      return () => { released += 1 }
    },
    resolveEntry: () => ({
      harnessRoot: "C:/repo/desktop/harnesses/deepseek-harness",
      acpBinPath: "C:/repo/acp/bin.ts",
      loaderPath: "C:/repo/loader.mjs",
      compositionPath: "C:/repo/composition.yml",
    }) as never,
    resolveLocalEngineLaunch: async () => ({ ok: true as const, baseUrl: "http://127.0.0.1:11539", token: "t" }),
    acquireLocalEngineModel: async (input) => {
      acquisitions.push({ modelTag: input.modelTag, modelId: input.modelId })
      if (boundary === "throws") throw new Error("synthetic acquisition failure")
      if (boundary === "cancelled") registeredController?.abort()
      return {
        operationId: "op-1",
        outcome: boundary === "cancelled" ? { ok: true as const } : {
          ok: false as const,
          code: "local_engine_model_load_failed",
          message: "Model A failed to load.",
        },
        progress: {
          operationId: "op-1",
          modelId: input.modelId,
          modelTag: input.modelTag,
          phase: "failed" as const,
          engineGeneration: 3,
          observedStatus: "error" as const,
          statusRead: "answered" as const,
          elapsedMs: 1,
        },
      }
    },
    directSpawn: (command) => {
      spawned.push(command)
      throw new Error("the harness must not be spawned against a model that is not loaded")
    },
  })

  const request = {
    providerId: "external-agent",
    capabilityId: CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id,
    runId: "run_h06",
    policyContext: {
      runId: "run_h06",
      permissionMode: "edit" as const,
      workspace: { id: "workspace_h06", rootRef: "local:C:/repo", conversationId: "conv_h06" },
    },
    input: {
      goal: "Inspect the workspace",
      displayPrompt: "Inspect the workspace",
      workspaceRoot: "C:/repo",
      selectedModelId: "creator-local:model-a",
    },
  } as unknown as Parameters<ReturnType<typeof createCodevalancheDesktopDeepseekHarnessExternalAgentProvider>["execute"]>[0]

  const outcome = await provider.execute(request)
  assert.deepEqual(
    acquisitions,
    [{ modelTag: "model-a", modelId: "creator-local:model-a" }],
    "the DeepSeek route spawned without asking the acquisition authority for the weights",
  )
  assert.deepEqual(spawned, [], "a model that could not be loaded still spawned a harness child")
  assert.equal(outcome.ok, false)
  assert.equal((outcome as { error: { code: string } }).error.code,
    boundary === "refused" ? "local_engine_model_load_failed"
      : boundary === "cancelled" ? "local_engine_model_wait_aborted" : "local_engine_model_start_failed")
  assert.equal(released, 1, "every rejected acquisition must release its run controller")
})
}

test("every local-engine harness route reaches the engine through the one acquisition authority", async () => {
  // The mandate's requirement is not "a wait exists" but "one caller asks".
  // Each route that executes a Codevalanche-served local model must reach the
  // engine through this module; a fourth route that re-implements the load is
  // exactly the split this item is about.
  const routes = [
    "lib/desktop/deepseekHarnessExternalAgentProvider.ts",
  ]
  const missing: string[] = []
  for (const route of routes) {
    const text = await fs.readFile(route, "utf8")
    if (!text.includes("codevalancheDesktopLocalEngineModelReadyWait.ts")) missing.push(route)
  }
  assert.deepEqual(
    missing,
    [],
    "a local-engine route assembles its own model acquisition instead of using the authority",
  )
  // And the authority asks the engine to load through the lifecycle action.
  const startCallers = await Promise.all([
    "lib/desktop/local-models/codevalancheDesktopLocalEngineModelReadyWait.ts",
  ].map((file) => fs.readFile(file, "utf8")))
  for (const text of startCallers) {
    assert.ok(text.includes("executeCodevalancheDesktopLocalAiRuntimeLifecycleAction"))
  }
})
