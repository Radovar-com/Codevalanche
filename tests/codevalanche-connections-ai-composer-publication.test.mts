import "./_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { createInitialStudioChatState, reduceStudioChat } from "../app/studio/_state/studioChatSlice.ts"
import { createStudioChatModelDiscovery } from "../app/studio/_components/containers/studioChatModelDiscovery.ts"
import { fetchCodevalancheDesktopModels } from "../lib/desktop/codevalancheDesktopModelPickerClient.ts"
import { bindCodevalancheDesktopModelsAuthorityProfileScope, readCodevalancheDesktopModelsAuthoritySnapshot, __resetCodevalancheDesktopModelsAuthoritySnapshotForTests } from "../lib/desktop/codevalancheDesktopModelsAuthoritySnapshot.ts"
import { configuredPresentationFixture } from "./_helpers/codevalancheConfiguredPresentationFixture.mts"
const subscriberName = "../app/studio/_components/containers/useStudioChatPublishedModels.ts"
const subscriber = await import(subscriberName).catch(() => null)
const catalogFields = new Set(["chatModelOptions", "chatModelsStatus", "chatModelsFallbackReason", "chatModelConnections", "chatProviderCatalogs", "chatModelsReadOnlyPresentation"])
function fixture(selection = "codex:previous") {
  let state: any = { preference: { account: "actual-account-A", harness: "codex" }, chat: { ...createInitialStudioChatState({ selectedChatModelId: selection }),
    isRunningAgent: true, agentPrompt: "unsent draft", pendingPrompt: { body: "accepted request" }, plan: { status: "ready", planId: "retained-plan" }, latestRun: { runId: "active-run" } } }
  const original = state
  const actions: any[] = []
  let world = "previous", requests = 0
  const fetchImpl = async () => { requests++; return Response.json({ source: "live", degraded: false, revalidating: false,
    fallbackReason: null, catalogGeneration: world, defaultModelId: "codex:" + world,
    models: [{ id: "codex:" + world, label: world, provider: "codex", source: "live-discovery" }], connections: [] }) }
  const discovery = createStudioChatModelDiscovery({ dispatch: (action: any) => { actions.push(action); state = reduceStudioChat(state, action) },
    readDesktopMode: () => ({ enabled: true }), readSelectedModelId: () => state.chat.selectedChatModelId,
    fetchDesktopModels: options => fetchCodevalancheDesktopModels(fetchImpl as never, options), fetchCodevalancheModels: async () => { throw Error("no web fallback") },
    fetchDesktopRuntimeModels: async () => [], mergeModelsWithDesktopRuntimeModels: base => base, scheduleRevalidationPoll: () => () => {} }) as any
  return { discovery, original, state: () => state, actions, setWorld: (value: string) => { world = value }, read: () => fetchCodevalancheDesktopModels(fetchImpl as never), requests: () => requests }
}
test("read-only catalog adoption preserves every selection/run/draft/plan/preference field including empty/auto/native_default", async () => {
  for (const selection of ["", "auto", "native_default", "codex:previous"]) {
    __resetCodevalancheDesktopModelsAuthoritySnapshotForTests()
    const f = fixture(selection)
    assert.equal(typeof f.discovery.adoptPublishedDesktopModels, "function", "existing discovery must consume the shared presentation read-only")
    await f.read()
    assert.equal(f.discovery.adoptPublishedDesktopModels(readCodevalancheDesktopModelsAuthoritySnapshot()), true)
    assert.deepEqual(f.state().chat.chatModelOptions.map((model: any) => model.id), ["codex:previous"])
    for (const key of Object.keys(f.original.chat)) if (!catalogFields.has(key)) assert.equal(f.state().chat[key], f.original.chat[key], key)
    assert.equal(f.state().preference, f.original.preference)
    assert.equal(f.state().chat.selectedChatModelId, selection)
    assert.equal(f.actions[0].type, "chat/adoptModelCatalogPresentation")
  }
})
test("actual model client publication reaches the discovery/reducer without another HTTP read or changed run selection", async () => {
  __resetCodevalancheDesktopModelsAuthoritySnapshotForTests()
  const f = fixture()
  await f.discovery.loadCodevalancheChatModels()
  f.setWorld("current"); await f.read()
  assert.equal(typeof f.discovery.adoptPublishedDesktopModels, "function")
  const count = f.requests()
  assert.equal(f.discovery.adoptPublishedDesktopModels(readCodevalancheDesktopModelsAuthoritySnapshot()), true)
  assert.equal(f.requests(), count)
  assert.deepEqual(f.state().chat.chatModelOptions.map((model: any) => model.id), ["codex:current"])
  assert.equal(f.state().chat.selectedChatModelId, "codex:previous"); assert.equal(f.state().chat.isRunningAgent, true)
  assert.equal(f.discovery.adoptPublishedDesktopModels(readCodevalancheDesktopModelsAuthoritySnapshot()), false, "same publication is consumed once")
})
test("private subscriber ignores stale profile/epoch callbacks and does not promote configured UUID metadata", async () => {
  __resetCodevalancheDesktopModelsAuthoritySnapshotForTests()
  assert.equal(typeof subscriber?.subscribeStudioChatPublishedModels, "function")
  let authority = "epoch-A", profile = "tenant\0A"
  bindCodevalancheDesktopModelsAuthorityProfileScope(profile)
  const f = fixture()
  const stop = subscriber!.subscribeStudioChatPublishedModels({ profileKey: profile, authorityKey: authority,
    isCurrent: () => authority === "epoch-A" && profile === "tenant\0A", adopt: f.discovery.adoptPublishedDesktopModels })
  await f.read(); assert.equal(f.actions.length, 1)
  authority = "epoch-B"; f.setWorld("stale-epoch"); await f.read(); assert.equal(f.actions.length, 1)
  profile = "tenant\0B"; bindCodevalancheDesktopModelsAuthorityProfileScope(profile); f.setWorld("profile-B"); await f.read(); assert.equal(f.actions.length, 1)
  stop()
  assert.deepEqual(f.state().chat.chatModelOptions.map((model: any) => model.id), ["codex:previous"])
})

test("a composer's own publication preserves its existing load/revalidation path without double dispatch", async () => {
  __resetCodevalancheDesktopModelsAuthoritySnapshotForTests(); bindCodevalancheDesktopModelsAuthorityProfileScope("tenant\0A")
  assert.equal(typeof subscriber?.subscribeStudioChatPublishedModels, "function")
  const f = fixture()
  const stop = subscriber!.subscribeStudioChatPublishedModels({ profileKey: "tenant\0A", authorityKey: "A", isCurrent: () => true, adopt: f.discovery.adoptPublishedDesktopModels })
  await f.discovery.loadCodevalancheChatModels()
  assert.deepEqual(f.actions.map((action: any) => action.type), ["chat/setModelDiscovery"])
  stop()
})

test("mutable subscription inputs and an A-B-A scope transition cannot revive the old subscription", async () => {
  __resetCodevalancheDesktopModelsAuthoritySnapshotForTests(); bindCodevalancheDesktopModelsAuthorityProfileScope("tenant\0A")
  assert.equal(typeof subscriber?.subscribeStudioChatPublishedModels, "function")
  const f = fixture(), input: any = { profileKey: "tenant\0A", authorityKey: "A", isCurrent: () => true, adopt: f.discovery.adoptPublishedDesktopModels }
  const stop = subscriber!.subscribeStudioChatPublishedModels(input)
  input.profileKey = "tenant\0B"; input.authorityKey = "B"
  bindCodevalancheDesktopModelsAuthorityProfileScope("tenant\0B"); await f.read()
  bindCodevalancheDesktopModelsAuthorityProfileScope("tenant\0A"); await f.read()
  assert.equal(f.actions.length, 0)
  stop()
})

test("a delayed older composer HTTP result cannot overwrite a newer foreign canonical publication", async () => {
  __resetCodevalancheDesktopModelsAuthoritySnapshotForTests(); bindCodevalancheDesktopModelsAuthorityProfileScope("tenant\0A")
  let release!: (response: Response) => void
  const held = new Promise<Response>(resolve => { release = resolve })
  let state: any = { chat: createInitialStudioChatState({ selectedChatModelId: "auto" }) }
  const response = (name: string) => Response.json({ source: "live", degraded: false, revalidating: false, fallbackReason: null,
    defaultModelId: "codex:" + name, models: [{ id: "codex:" + name, label: name, provider: "codex" }], connections: [] })
  const discovery: any = createStudioChatModelDiscovery({ dispatch: (action: any) => { state = reduceStudioChat(state, action) }, readDesktopMode: () => ({ enabled: true }),
    fetchDesktopModels: options => fetchCodevalancheDesktopModels(async () => held, options), fetchCodevalancheModels: async () => { throw Error("no web") },
    fetchDesktopRuntimeModels: async () => [], mergeModelsWithDesktopRuntimeModels: base => base, scheduleRevalidationPoll: () => () => {} })
  const stop = subscriber!.subscribeStudioChatPublishedModels({ profileKey: "tenant\0A", authorityKey: "A", isCurrent: () => true, adopt: discovery.adoptPublishedDesktopModels })
  const loading = discovery.loadCodevalancheChatModels()
  await new Promise<void>(resolve => setImmediate(resolve))
  await fetchCodevalancheDesktopModels(async () => response("current"))
  release(response("retired")); await loading
  assert.deepEqual(state.chat.chatModelOptions.map((model: any) => model.id), ["codex:current"])
  assert.equal(state.chat.selectedChatModelId, "auto")
  stop()
})

test("configured connection UUIDs and descriptive model references never become executable composer options", async () => {
  __resetCodevalancheDesktopModelsAuthoritySnapshotForTests()
  const { inventory } = await configuredPresentationFixture(), f = fixture("native_default")
  await fetchCodevalancheDesktopModels(async () => Response.json({ source: "live", degraded: false, revalidating: false,
    fallbackReason: null, defaultModelId: "", models: [], connections: [], configuredConnectionInventory: inventory }))
  assert.equal(readCodevalancheDesktopModelsAuthoritySnapshot()?.presentation?.configuredConnectionInventory?.entries.length, 3)
  f.discovery.adoptPublishedDesktopModels(readCodevalancheDesktopModelsAuthoritySnapshot())
  assert.deepEqual(f.state().chat.chatModelOptions, [])
  assert.equal(f.state().chat.selectedChatModelId, "native_default")
  assert.equal(f.state().chat.isRunningAgent, true)
})

test("a failed shared catalog read retains current options and never cancels the existing recovery reader", async () => {
  __resetCodevalancheDesktopModelsAuthoritySnapshotForTests()
  const f = fixture(); await f.discovery.loadCodevalancheChatModels()
  await fetchCodevalancheDesktopModels(async () => Response.json({ source: "fallback", degraded: true, revalidating: false,
    fallbackReason: "live_discovery_failed", defaultModelId: "", models: [], connections: [] }))
  f.discovery.adoptPublishedDesktopModels(readCodevalancheDesktopModelsAuthoritySnapshot())
  assert.deepEqual(f.state().chat.chatModelOptions.map((model: any) => model.id), ["codex:previous"])
  assert.equal(f.state().chat.chatModelsStatus, "mixed")
  assert.equal(f.state().chat.chatModelsFallbackReason, "live_discovery_failed")
})

test("an unsettled foreign metadata read leaves the composer's actual existing discovery request alive", async () => {
  __resetCodevalancheDesktopModelsAuthoritySnapshotForTests(); bindCodevalancheDesktopModelsAuthorityProfileScope("tenant\0A")
  let release!: (response: Response) => void, signal: AbortSignal | undefined
  const held = new Promise<Response>(resolve => { release = resolve })
  const f = fixture()
  const discovery: any = createStudioChatModelDiscovery({ dispatch: () => {}, readDesktopMode: () => ({ enabled: true }),
    fetchDesktopModels: options => { signal = options?.signal; return fetchCodevalancheDesktopModels(async () => held, options) },
    fetchCodevalancheModels: async () => { throw Error("no web") }, fetchDesktopRuntimeModels: async () => [], mergeModelsWithDesktopRuntimeModels: base => base })
  const loading = discovery.loadCodevalancheChatModels()
  await new Promise<void>(resolve => setImmediate(resolve))
  await fetchCodevalancheDesktopModels(async () => Response.json({ source: "live", degraded: false, revalidating: true,
    fallbackReason: null, defaultModelId: "codex:pending", models: [{ id: "codex:pending", label: "pending", provider: "codex" }], connections: [] }))
  discovery.adoptPublishedDesktopModels(readCodevalancheDesktopModelsAuthoritySnapshot())
  assert.equal(signal?.aborted, false)
  release(Response.json({ source: "live", degraded: false, revalidating: false, fallbackReason: null, defaultModelId: "codex:current",
    models: [{ id: "codex:current", label: "current", provider: "codex" }], connections: [] }))
  await loading; discovery.cancelPending(); f.discovery.cancelPending()
})
