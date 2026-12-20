/**
 * THE PROGRESSIVE CATALOG FINALLY HAS A READER — Lot 4 / 4B.1, review finding
 * (2026-09-12).
 *
 * Lane L4 built the per-provider catalog resource and the models route has
 * published `providerCatalogs` (fresh / stale / loading / error per provider,
 * under the authority generation) ever since. Nothing in the renderer read it.
 * The consequence was not a wrong answer but an unexplainable one: a catalog
 * published early BECAUSE one provider was still out looked simply short, and a
 * provider serving a remembered list looked identical to one serving a current
 * one.
 *
 * Four seams, each asserted here:
 *
 * 1. The host SNAPSHOT has to contain the provider whose probe is still in
 *    flight. It listed only providers with a value or a recorded failure, so the
 *    single state a reader most needs — "still loading" — could never reach the
 *    wire.
 * 2. The CLIENT has to carry the field instead of dropping it, and must refuse a
 *    state word it does not know rather than passing it to the picker.
 * 3. The DISCOVERY dispatch has to carry it into Studio state, and an answer
 *    that publishes none must leave the last known states standing — the rule
 *    `connections` already follows.
 * 4. The PICKER has to turn it into a sentence per provider, and say nothing at
 *    all about a provider that is fresh.
 *
 * What stays untouched on purpose: what is SELECTABLE. These rows are notes; the
 * resolved selection and the readiness rules remain the only authority over what
 * the composer will send.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { createCodevalancheDesktopProviderCatalogResource } from "../../lib/desktop/codevalancheDesktopProviderCatalogResource.ts"
import { fetchCodevalancheDesktopModels } from "../../lib/desktop/codevalancheDesktopModelPickerClient.ts"
import { createStudioChatModelDiscovery } from "../../app/studio/_components/containers/studioChatModelDiscovery.ts"
import { describeCodevalancheProviderCatalogRows } from "../../app/studio/_components/codevalancheStudioProviderCatalogRows.ts"
import { createInitialStudioChatState, studioReducer } from "../../app/studio/_state/studioReducer.ts"
import type { StudioAction } from "../../app/studio/_state/studioReducer.ts"

test("a provider whose probe is still in flight reaches the snapshot as loading", async () => {
  const resource = createCodevalancheDesktopProviderCatalogResource<readonly string[]>()
  let release: ((value: readonly string[]) => void) | null = null
  const pending = new Promise<readonly string[]>((resolve) => { release = resolve })

  // Budget 0: the reader publishes what is known NOW and does not wait, which is
  // the whole point of the budget. The probe keeps running.
  const published = await resource.resolve({
    providerId: "openai-compatible-local",
    authorityGeneration: "gen-1",
    budgetMs: 0,
    produce: () => pending,
  })
  assert.equal(published.state, "loading")

  const snapshot = resource.snapshot()
  const entry = snapshot.find((candidate) => candidate.providerId === "openai-compatible-local")
  assert.ok(entry, "the provider still being probed was missing from the snapshot entirely")
  assert.equal(entry.state, "loading")
  assert.equal(entry.value, null)

  release?.(["late-model"])
  await resource.settled("openai-compatible-local")
  assert.equal(
    resource.snapshot().find((candidate) => candidate.providerId === "openai-compatible-local")?.state,
    "fresh",
  )
})

function modelsResponse(providerCatalogs: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      source: "live",
      degraded: false,
      fallbackReason: null,
      defaultModelId: "codex:gpt-6",
      models: [{
        id: "codex:gpt-6",
        label: "GPT-6",
        provider: "codex",
        modelChoice: { driverId: "codex", modelId: "gpt-6", harnessId: "codex", connectionId: null },
      }],
      connections: [],
      providerCatalogs,
    }),
  } as never
}

test("the client carries the per-provider states and refuses an invented one", async () => {
  const result = await fetchCodevalancheDesktopModels((async () => modelsResponse([
    { providerId: "lmstudio", state: "fresh", error: null, modelCount: 3 },
    { providerId: "openai-compatible-local", state: "loading", error: null, modelCount: 0 },
    { providerId: "creator-local", state: "stale", error: "lmstudio_discovery_degraded", modelCount: 2 },
    // Neither of these is a state this build can render.
    { providerId: "invented", state: "warming-up", error: null, modelCount: 0 },
    { providerId: "", state: "fresh", error: null, modelCount: 0 },
  ])) as never)

  assert.deepEqual(result.response.providerCatalogs, [
    { providerId: "lmstudio", state: "fresh", error: null, modelCount: 3 },
    { providerId: "openai-compatible-local", state: "loading", error: null, modelCount: 0 },
    { providerId: "creator-local", state: "stale", error: "lmstudio_discovery_degraded", modelCount: 2 },
  ])
})

test("a host that publishes no per-provider states stays silent rather than empty", async () => {
  const result = await fetchCodevalancheDesktopModels((async () => modelsResponse(undefined)) as never)
  assert.equal(result.response.providerCatalogs, undefined)
})

test("the discovery dispatch carries the states into Studio state", async t => {
  const dispatched: StudioAction[] = []
  const discovery = createStudioChatModelDiscovery({
    dispatch: (action) => dispatched.push(action as StudioAction),
    readDesktopMode: () => ({ enabled: true }),
    fetchDesktopModels: async () => ({
      status: "live",
      error: null,
      response: {
        source: "live",
        degraded: false,
        fallbackReason: null,
        defaultModelId: "codex:gpt-6",
        models: [{ id: "codex:gpt-6", label: "GPT-6", provider: "codex" } as never],
        selectedModelChoice: null,
        connections: [],
        providerCatalogs: [
          { providerId: "openai-compatible-local", state: "loading", error: null, modelCount: 0 },
        ],
      },
    }),
    fetchCodevalancheModels: async () => ({ } as never),
    fetchDesktopRuntimeModels: async () => [],
    mergeModelsWithDesktopRuntimeModels: (base) => base,
  })
  t.after(() => discovery.invalidateModelAuthority())

  await discovery.loadCodevalancheChatModels()
  const answer = dispatched.find((action) => action.type === "chat/setModelDiscovery")
  assert.ok(answer && answer.type === "chat/setModelDiscovery")
  assert.deepEqual(answer.providerCatalogs, [
    { providerId: "openai-compatible-local", state: "loading", error: null, modelCount: 0 },
  ])

  // And Studio state keeps them, without a later answer that published none
  // wiping what is known — the rule `chatModelConnections` already follows.
  const seeded = studioReducer(
    { chat: createInitialStudioChatState() } as never,
    answer,
  ) as { chat: { chatProviderCatalogs: readonly unknown[] } }
  assert.deepEqual(seeded.chat.chatProviderCatalogs, [
    { providerId: "openai-compatible-local", state: "loading", error: null, modelCount: 0 },
  ])
  const afterSilentAnswer = studioReducer(seeded as never, {
    ...answer,
    providerCatalogs: null,
  }) as { chat: { chatProviderCatalogs: readonly unknown[] } }
  assert.deepEqual(afterSilentAnswer.chat.chatProviderCatalogs, seeded.chat.chatProviderCatalogs)
})

test("a catalog-only provider shows its product name, never its id (Maintainer's PC, 21 Nov 2026: \"ollama: no models listed\")", () => {
  const rows = describeCodevalancheProviderCatalogRows([{ providerId: "ollama", state: "error", error: "connection refused", modelCount: 0 }])
  assert.deepEqual(rows.map(row => row.label), ["Ollama"])
})

test("empty optional local endpoints do not add unavailable-model banners to the picker", () => {
  const rows = describeCodevalancheProviderCatalogRows([
    { providerId: "lmstudio", state: "error", error: "connection refused", modelCount: 0 },
    { providerId: "openai-compatible-local", state: "error", error: "connection refused", modelCount: 0 },
    { providerId: "codex", state: "error", error: "account expired", modelCount: 0 },
  ])
  assert.deepEqual(rows.map(row => row.providerId), ["codex"])
})

test("the picker states one row per provider that is not fresh, and nothing for the rest", () => {
  const rows = describeCodevalancheProviderCatalogRows([
    { providerId: "lmstudio", state: "fresh", error: null, modelCount: 3 },
    { providerId: "openai-compatible-local", state: "loading", error: null, modelCount: 0 },
    { providerId: "creator-local", state: "stale", error: "probe_failed", modelCount: 2 },
    { providerId: "ollama", state: "error", error: "connection refused", modelCount: 0 },
  ])

  assert.deepEqual(rows.map((row) => row.providerId), [
    "openai-compatible-local",
    "creator-local",
    "ollama",
  ])
  assert.deepEqual(rows.map((row) => row.messageKey), [
    "studio.core.providerCatalogLoading",
    "studio.core.providerCatalogStale",
    "studio.core.providerCatalogUnavailable",
  ])
  // The provider's own name, never the raw id, when this build knows one.
  assert.equal(rows[0]?.label, "Local OpenAI-Compatible")
  assert.equal(describeCodevalancheProviderCatalogRows([]).length, 0)
  assert.equal(describeCodevalancheProviderCatalogRows(null).length, 0)
})

/**
 * THE EVIDENCE TRAVELS WITH THE LIST IT EXPLAINS.
 *
 * Measured in the Playwright proxy before this was fixed (evidence:
 * _build/plan-20260912/f2/raw/picker-dom.json): the host answered with two
 * per-provider states and the picker rendered with an EMPTY providerCatalogs and
 * an empty providerConnections beside a full model list. The conversation-scoped
 * reset carried the model options over and reset everything else, so the rows
 * survived and the evidence explaining them did not — which is also why the
 * composer's "why can this not run" copy (audit 2026-09-11 #13) never appeared.
 *
 * Both describe THIS MACHINE and the signed-in accounts, not the conversation, so
 * they travel with the list — and are dropped for exactly the case that retires
 * the list itself.
 */
test("a conversation-scoped reset keeps the authority evidence that explains its model list", async () => {
  const { createEmptyConversationChatState } = await import(
    "../../app/studio/_components/containers/studioConversationChatState.ts"
  )
  const base = {
    ...createInitialStudioChatState(),
    chatModelOptions: [{ id: "codex:gpt-6", label: "GPT-6", provider: "codex" }],
    selectedChatModelId: "codex:gpt-6",
    chatModelsStatus: "live",
    chatModelConnections: [{ providerId: "codex", status: "ready" }],
    chatProviderCatalogs: [
      { providerId: "openai-compatible-local", state: "loading", error: null, modelCount: 0 },
    ],
  } as never as Parameters<typeof createEmptyConversationChatState>[0]

  const opened = createEmptyConversationChatState(base)
  assert.deepEqual(opened.chatModelOptions, base.chatModelOptions, "the list itself is carried, as before")
  assert.deepEqual(opened.chatProviderCatalogs, base.chatProviderCatalogs)
  assert.deepEqual(opened.chatModelConnections, base.chatModelConnections)

  // And retiring the authority retires its evidence: a state that described a
  // credential or a binary that is gone must not outlive the list it described.
  const retired = createEmptyConversationChatState(
    base,
    { workspaceId: "w", conversationId: "c" },
    { reuseValidatedModelAuthority: false },
  )
  assert.deepEqual(retired.chatModelOptions, [])
  assert.deepEqual(retired.chatProviderCatalogs, [])
  assert.deepEqual(retired.chatModelConnections, [])
})
