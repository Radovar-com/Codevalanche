import assert from "node:assert/strict"
import test from "node:test"

import {
  STUDIO_CHAT_MODEL_DISCOVERY_RECOVERY_BACKOFF_MS,
  STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_BACKOFF_MS,
  createStudioChatModelDiscovery,
} from "../../app/studio/_components/containers/studioChatModelDiscovery.ts"
import {
  resolveCodevalancheStudioModelSelection,
} from "../../app/studio/_components/codevalancheStudioResolvedModelSelection.ts"
import { canSubmitCodevalancheStudioComposerPrompt } from "../../app/studio/_components/codevalancheStudioComposerSubmitGate.ts"
import type { CodevalancheChatModelOption } from "../../app/studio/_components/CodevalancheStudioModelPicker.tsx"
import type { CodevalancheDesktopModelClientResult } from "../../lib/desktop/codevalancheDesktopModelPickerClient.ts"

/**
 * H90 — THE CLIENT HALF OF "THE PICKER EMPTIES AFTER A STOP AND STAYS EMPTY".
 *
 * Measured on the owner's installed 0.2.7755 (2026-09-20, real profile). After
 * Stop + leaving the conversation + returning, the route answered 200 with
 * fifteen rows — having LOST the three local ones — and said
 * `degraded: true, source: "fallback", fallbackReason: "empty_live_discovery"`.
 *
 * The client had exactly one notion of "this is not an authoritative list": the
 * route did not answer at all (`error !== null`). A degraded answer that DID
 * arrive was dispatched straight over the list the picker was showing. So the
 * local section disappeared, searching "qwen" said "No models found", the
 * composer's selected id `creator-local:qwen3.8:27b` was no longer in the
 * catalog, its trigger fell back to the raw id, and the submit gate's
 * `hasRunnableModel` went false — Enter and the Send button did nothing, with
 * no message saying why. It stayed that way for over nine minutes, because the
 * answer also said `revalidating: false` and the poll only runs while something
 * is unsettled.
 *
 * `degraded` is the host stating that a read IT owns failed (an external local
 * endpoint the user left enabled never sets it). That is the same statement the
 * host's own per-provider resource makes about itself — a failed refresh never
 * discards a known catalog — and the client now honours it.
 */

const LOCAL_MODEL_ID = "creator-local:qwen3.8:27b"

function option(id: string): CodevalancheChatModelOption {
  return {
    id,
    label: id === LOCAL_MODEL_ID ? "Qwen3.8 27B (local)" : id,
    provider: id.split(":")[0] ?? "codex",
    source: "live-discovery",
    modelChoice: {
      providerId: id.split(":")[0] ?? "codex",
      driverId: id.split(":")[0] ?? "codex",
      modelId: id,
      harnessId: "codex",
    },
    harnessAvailability: [{ harnessId: "codex", executable: true, reason: null }],
  } as unknown as CodevalancheChatModelOption
}

function liveResult(ids: string[]): CodevalancheDesktopModelClientResult {
  return {
    status: "live",
    error: null,
    response: {
      source: "live",
      degraded: false,
      fallbackReason: null,
      defaultModelId: ids[0] ?? "",
      models: ids.map(option),
      selectedModelChoice: null,
      connections: [],
      revalidating: false,
      catalogGeneration: "1:0",
      providerCatalogs: [{ providerId: "creator-local", state: "fresh", error: null, modelCount: 3 }],
    },
  }
}

/**
 * The exact answer of 2026-09-20T20:26:12.778Z: a 200 with the remote rows
 * intact and every live row gone, because the provider Codevalanche runs had
 * not reported inside the first-answer budget.
 */
function degradedFallbackResult(ids: string[]): CodevalancheDesktopModelClientResult {
  return {
    status: "fallback",
    error: null,
    response: {
      source: "fallback",
      degraded: true,
      fallbackReason: "empty_live_discovery",
      defaultModelId: "",
      models: ids.map(option),
      selectedModelChoice: null,
      connections: [],
      revalidating: true,
      catalogGeneration: "1:0",
      providerCatalogs: [{ providerId: "creator-local", state: "loading", error: null, modelCount: 0 }],
    },
  }
}

/** A machine that genuinely has no live source: nothing failed, nothing to keep. */
function plainEmptyResult(): CodevalancheDesktopModelClientResult {
  return {
    status: "fallback",
    error: null,
    response: {
      source: "fallback",
      degraded: false,
      fallbackReason: "empty_live_discovery",
      defaultModelId: "",
      models: [],
      selectedModelChoice: null,
      connections: [],
      revalidating: false,
    },
  }
}

/** The settings an old list was derived from are not the ones in force. */
function settingsAuthorityUnavailableResult(): CodevalancheDesktopModelClientResult {
  return {
    status: "fallback",
    error: null,
    response: {
      source: "fallback",
      degraded: true,
      fallbackReason: "settings_authority_unavailable",
      defaultModelId: "",
      models: [],
      selectedModelChoice: null,
      connections: [],
      revalidating: false,
    },
  }
}

type Dispatched = {
  type: string
  models?: Array<{ id: string }>
  status?: string
  fallbackReason?: unknown
  providerCatalogs?: unknown
}

function harness(results: Array<CodevalancheDesktopModelClientResult>) {
  const dispatched: Dispatched[] = []
  const scheduled: Array<{ run: () => void; delayMs: number }> = []
  let fetches = 0
  const discovery = createStudioChatModelDiscovery({
    dispatch: (action) => dispatched.push(action as never),
    readDesktopMode: () => ({ enabled: true }),
    fetchDesktopModels: async () => {
      const next = results[Math.min(fetches, results.length - 1)]!
      fetches += 1
      return next
    },
    fetchCodevalancheModels: async () => { throw new Error("web path must not run") },
    fetchDesktopRuntimeModels: async () => [],
    mergeModelsWithDesktopRuntimeModels: (base) => base,
    scheduleRevalidationPoll: (run, delayMs) => {
      const entry = { run, delayMs }
      scheduled.push(entry)
      return () => {}
    },
  })
  return {
    discovery,
    scheduled,
    painted: () => dispatched.filter((a) => a.type === "chat/setModelDiscovery"),
  }
}

test("a degraded fallback keeps the local rows the picker was already showing", async () => {
  const h = harness([
    liveResult([LOCAL_MODEL_ID, "codex:gpt-5.6-luna"]),
    degradedFallbackResult(["codex:gpt-5.6-luna"]),
  ])
  await h.discovery.loadCodevalancheChatModels()
  await h.discovery.loadCodevalancheChatModels()
  const last = h.painted().at(-1)!
  assert.deepEqual(
    (last.models ?? []).map((model) => model.id),
    [LOCAL_MODEL_ID, "codex:gpt-5.6-luna"],
    "a read the host says IT degraded must not delete the provider's rows",
  )
  assert.equal(last.status, "mixed", "shown as degraded information, not as an empty catalog")
  assert.equal(last.fallbackReason, "empty_live_discovery")
  assert.deepEqual(
    last.providerCatalogs,
    [{ providerId: "creator-local", state: "loading", error: null, modelCount: 0 }],
    "…carrying THIS answer's per-provider verdicts, not the retained answer's",
  )
})

test("with no list to keep, a degraded fallback shows the models it does name and asks again", async () => {
  const h = harness([degradedFallbackResult(["moonshot:kimi-k3"])])
  await h.discovery.loadCodevalancheChatModels()
  const last = h.painted().at(-1)!
  assert.deepEqual((last.models ?? []).map((model) => model.id), ["moonshot:kimi-k3"],
    "an engine that failed must not empty the picker of the models of the others")
  assert.equal(h.scheduled.length, 1, "and the engine that failed is asked about again")
})

test("a degraded fallback arms the revalidation poll, not the transport backoff", async () => {
  const h = harness([
    liveResult([LOCAL_MODEL_ID]),
    degradedFallbackResult([]),
  ])
  await h.discovery.loadCodevalancheChatModels()
  await h.discovery.loadCodevalancheChatModels()
  assert.equal(h.scheduled.length, 1, "the answer must be asked about again")
  assert.equal(
    h.scheduled[0]!.delayMs,
    STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_BACKOFF_MS[0],
    "a provider with no verdict yet is on the fast ladder — the host will know within its 3 s probe",
  )
  assert.notEqual(
    h.scheduled[0]!.delayMs,
    STUDIO_CHAT_MODEL_DISCOVERY_RECOVERY_BACKOFF_MS[0],
    "the 5 s/15 s/45 s backoff is for a host that did not answer at all",
  )
})

test("the poll recovers the live catalog without the user touching anything", async () => {
  const h = harness([
    liveResult([LOCAL_MODEL_ID, "codex:gpt-5.6-luna"]),
    degradedFallbackResult(["codex:gpt-5.6-luna"]),
    liveResult([LOCAL_MODEL_ID, "codex:gpt-5.6-luna"]),
  ])
  await h.discovery.loadCodevalancheChatModels()
  await h.discovery.loadCodevalancheChatModels()
  h.scheduled[0]!.run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const recovered = h.painted().at(-1)!
  assert.equal(recovered.status, "live")
  assert.deepEqual((recovered.models ?? []).map((m) => m.id), [LOCAL_MODEL_ID, "codex:gpt-5.6-luna"])
})

test("an authoritative empty answer still empties the picker", async () => {
  const h = harness([liveResult([LOCAL_MODEL_ID]), plainEmptyResult()])
  await h.discovery.loadCodevalancheChatModels()
  await h.discovery.loadCodevalancheChatModels()
  const last = h.painted().at(-1)!
  assert.deepEqual(last.models, [], "nothing failed; the user simply has no live source")
  assert.equal(last.status, "fallback")
  assert.equal(h.scheduled.length, 0, "and nothing is armed to ask again on a timer")
})

test("an unavailable settings authority still empties the picker", async () => {
  const h = harness([liveResult([LOCAL_MODEL_ID]), settingsAuthorityUnavailableResult()])
  await h.discovery.loadCodevalancheChatModels()
  await h.discovery.loadCodevalancheChatModels()
  assert.deepEqual(
    h.painted().at(-1)!.models,
    [],
    "replaying a list under settings that are not in force would offer what cannot run",
  )
})

test("keeping the row is what keeps Send alive for the model the conversation was using", () => {
  const retained = [option(LOCAL_MODEL_ID), option("codex:gpt-5.6-luna")]
  const gate = (options: readonly CodevalancheChatModelOption[]) => {
    const resolved = resolveCodevalancheStudioModelSelection({
      requestedModelId: LOCAL_MODEL_ID,
      options,
      connections: null,
    })
    return {
      resolved,
      canSubmit: canSubmitCodevalancheStudioComposerPrompt({
        promptText: "summarise this file",
        readOnlyReason: null,
        hasWorkspace: true,
        hasRunnableModel: resolved.runnable,
        nativePermissionReady: true,
        isSubmittingPrompt: false,
        isRunningAgent: false,
        hasUploadingAttachments: false,
        hasReadyAttachment: false,
        blockingNotice: null,
      }),
    }
  }

  const kept = gate(retained)
  assert.equal(kept.resolved.runnable, true)
  assert.equal(kept.canSubmit, true, "the conversation's own model is still sendable")

  const wiped = gate([option("codex:gpt-5.6-luna")])
  assert.equal(wiped.canSubmit, false, "and this is the dead composer the owner met")
  assert.ok(
    wiped.resolved.reason,
    "…which must at least NAME itself: asked with the requested id, the resolver has a reason to "
      + "render, and the panel now passes that id instead of the resolved row's",
  )
  assert.equal(wiped.resolved.requestedModelId, LOCAL_MODEL_ID)
})
