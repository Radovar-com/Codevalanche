import assert from "node:assert/strict"
import test from "node:test"
import { createBrowserRemoteFetch } from "../../lib/browser-remote/browserRemoteFetch.ts"
import { resolveBrowserRemoteOperation } from "../../lib/browser-remote/browserRemoteOperations.ts"
import { createStudioChatModelDiscovery } from "../../app/studio/_components/containers/studioChatModelDiscovery.ts"

test("actual browser discovery URI reaches closed native PC models authority and preserves actual options/default", async () => {
  const model = { id: "codex:PC-model", label: "PC catalog model", provider: "codex", available: true }
  const pc = { source: "live" as const, degraded: false, fallbackReason: null, defaultModelId: model.id, models: [model] }
  const sent: unknown[] = []
  const read = createBrowserRemoteFetch({ origin: "https://viewer.example", localFetch: async () => { throw Error("no viewer service") }, resolveOperation: resolveBrowserRemoteOperation,
    transport: { request: async request => { sent.push(request.body); return { status: 200, headers: { "content-type": "application/json" }, body: pc } } } })
  const actions: unknown[] = []
  const discovery = createStudioChatModelDiscovery({ dispatch: action => actions.push(action), readDesktopMode: () => ({ enabled: false }),
    fetchDesktopModels: async () => { throw Error("native marker absent") },
    fetchCodevalancheModels: async () => { const response = await read("/api/codevalanche/models"); if (!response.ok) throw Error("model route unavailable"); return response.json() },
    fetchDesktopRuntimeModels: async () => [], mergeModelsWithDesktopRuntimeModels: models => models,
  })
  await discovery.loadCodevalancheChatModels()
  assert.deepEqual(sent, [{ operationId: "models.read", params: {} }])
  assert.deepEqual(actions.at(-1), { type: "chat/setModelDiscovery", models: [model], status: "live", fallbackReason: null, defaultModelId: model.id, connections: null })
  assert.equal(resolveBrowserRemoteOperation({ method: "GET", path: "/api/codevalanche/models", query: new URLSearchParams("unknown=1"), body: undefined }), null)
})
