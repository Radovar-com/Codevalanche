import assert from "node:assert/strict"
import test from "node:test"

import { createStudioChatModelDiscovery } from "../../app/studio/_components/containers/studioChatModelDiscovery.ts"
import type {
  CodevalancheDesktopModelClientResult,
  CodevalancheDesktopModelsReadOptions,
} from "../../lib/desktop/codevalancheDesktopModelPickerClient.ts"

/**
 * N29, 13 Oct: TWO ASKS IN ONE TURN ARE ONE QUESTION.
 *
 * At mount the container's identity effect and its H90 (re)entry effect both
 * load the model list in the same passive-effect flush. The second superseded
 * the first by request sequence, so the first request's answer was thrown
 * away on every boot: sidecar.log shows two `models route answered` lines in
 * the same millisecond (19 models each), and the boot's resource timing two
 * `d/models` entries started together, each holding one of WebView2's six
 * connections. A plain ask made in the same turn as a plain ask already on its
 * way — no invalidation between, same selected model — now adopts that request
 * instead of sending its own, and becomes the asker the answer is for (which
 * is exactly what superseding meant). Anything else still asks.
 */

function liveResult(models: string[]): CodevalancheDesktopModelClientResult {
  return {
    status: "live",
    error: null,
    response: {
      source: "live",
      degraded: false,
      fallbackReason: null,
      defaultModelId: models[0] ?? "",
      models: models.map((id) => ({ id, label: id, provider: "codex" } as never)),
      selectedModelChoice: null,
      connections: [],
      revalidating: false,
    },
  }
}

function harness(input: { readonly selectedModelId?: () => string | null } = {}) {
  const dispatched: Array<{ type: string; models?: Array<{ id: string }> }> = []
  const requests: CodevalancheDesktopModelsReadOptions[] = []
  const discovery = createStudioChatModelDiscovery({
    dispatch: (action) => dispatched.push(action as never),
    readSelectedModelId: input.selectedModelId,
    readDesktopMode: () => ({ enabled: true }),
    fetchDesktopModels: async (options) => {
      requests.push(options ?? {})
      return liveResult([`answer-${requests.length}`])
    },
    fetchCodevalancheModels: async () => { throw new Error("web path must not run") },
    fetchDesktopRuntimeModels: async () => [],
    mergeModelsWithDesktopRuntimeModels: (base) => base,
    scheduleRevalidationPoll: () => () => {},
  })
  const painted = () => dispatched
    .filter((action) => action.type === "chat/setModelDiscovery" && (action.models?.length ?? 0) > 0)
    .map((action) => action.models!.map((model) => model.id).join(","))
  return { discovery, requests, painted }
}

test("neutral cleanup retires reads and polls while the same instance can set up again", async () => {
  const dispatched: unknown[] = []
  const pending: Array<(value: CodevalancheDesktopModelClientResult) => void> = []
  const discovery = createStudioChatModelDiscovery({
    dispatch: action => dispatched.push(action), readDesktopMode: () => ({ enabled: true }),
    fetchDesktopModels: () => new Promise(resolve => { pending.push(resolve) }),
    fetchCodevalancheModels: async () => { throw new Error("web must not run") },
    fetchDesktopRuntimeModels: async () => [], mergeModelsWithDesktopRuntimeModels: base => base,
    scheduleRevalidationPoll: () => () => {},
  })
  const first = discovery.loadCodevalancheChatModels({ fresh: true })
  discovery.cancelPending()
  assert.equal(dispatched.length, 0, "neutral teardown must not dispatch an empty/loading catalog")
  const next = discovery.loadCodevalancheChatModels()
  pending[0]!(liveResult(["stale"]))
  await first
  const wake = discovery.loadCodevalancheChatModelsOnWake()
  assert.equal(pending.length, 2, "an old finally cannot clear the new generation's in-flight guard")
  await wake
  pending[1]!(liveResult(["current"]))
  await next
  assert.equal(dispatched.length, 1)
  assert.deepEqual((dispatched[0] as { models: unknown[] }).models, liveResult(["current"]).response.models)
})

test("the boot's two plain asks in one turn send ONE request, and its answer is painted", async () => {
  const h = harness()
  // The container's mount flush, in order: the identity effect invalidates
  // and asks, then the H90 effect asks.
  h.discovery.invalidateModelAuthority()
  const identityAsk = h.discovery.loadCodevalancheChatModels({ isCancelled: () => false })
  const reentryAsk = h.discovery.loadCodevalancheChatModels({ isCancelled: () => false })
  await Promise.all([identityAsk, reentryAsk])
  assert.equal(h.requests.length, 1)
  assert.deepEqual(h.painted(), ["answer-1"])
})

test("the adopted request answers the LAST asker, exactly as superseding did", async () => {
  let firstCancelled = false
  let secondCancelled = false
  const h = harness()
  const first = h.discovery.loadCodevalancheChatModels({ isCancelled: () => firstCancelled })
  const second = h.discovery.loadCodevalancheChatModels({ isCancelled: () => secondCancelled })
  // The first asker leaving changes nothing: it had been superseded.
  firstCancelled = true
  await Promise.all([first, second])
  assert.equal(h.requests.length, 1)
  assert.deepEqual(h.painted(), ["answer-1"])

  const again = harness()
  let lastCancelled = false
  const a = again.discovery.loadCodevalancheChatModels({ isCancelled: () => false })
  const b = again.discovery.loadCodevalancheChatModels({ isCancelled: () => lastCancelled })
  // The asker the answer is for leaving drops it, as a superseded first ask
  // could never have painted either.
  lastCancelled = true
  await Promise.all([a, b])
  assert.equal(again.requests.length, 1)
  assert.deepEqual(again.painted(), [])
})

test("an ask in a LATER turn still sends its own request", async () => {
  const h = harness()
  const first = h.discovery.loadCodevalancheChatModels()
  await Promise.resolve()
  const second = h.discovery.loadCodevalancheChatModels()
  await Promise.all([first, second])
  assert.equal(h.requests.length, 2)

  const sequential = harness()
  await sequential.discovery.loadCodevalancheChatModels()
  await sequential.discovery.loadCodevalancheChatModels()
  assert.equal(sequential.requests.length, 2)
  assert.deepEqual(sequential.painted(), ["answer-1", "answer-2"])
})

test("an explicit refresh never adopts, and is never adopted", async () => {
  const h = harness()
  const plain = h.discovery.loadCodevalancheChatModels()
  const fresh = h.discovery.loadCodevalancheChatModels({ fresh: true })
  const plainAfterFresh = h.discovery.loadCodevalancheChatModels()
  await Promise.all([plain, fresh, plainAfterFresh])
  assert.equal(h.requests.length, 3)
  assert.equal(h.requests[1]!.fresh, true)
  assert.deepEqual(h.painted().at(-1), "answer-3")
})

test("an invalidation between the asks, or a different selected model, asks again", async () => {
  const invalidated = harness()
  const before = invalidated.discovery.loadCodevalancheChatModels()
  invalidated.discovery.invalidateModelAuthority()
  const after = invalidated.discovery.loadCodevalancheChatModels()
  await Promise.all([before, after])
  assert.equal(invalidated.requests.length, 2)
  assert.deepEqual(invalidated.painted(), ["answer-2"])

  let selected: string | null = "model-a"
  const reselected = harness({ selectedModelId: () => selected })
  const asA = reselected.discovery.loadCodevalancheChatModels()
  selected = "model-b"
  const asB = reselected.discovery.loadCodevalancheChatModels()
  await Promise.all([asA, asB])
  assert.equal(reselected.requests.length, 2)
  assert.deepEqual(reselected.requests.map((request) => request.selectedModelId), ["model-a", "model-b"])
})
