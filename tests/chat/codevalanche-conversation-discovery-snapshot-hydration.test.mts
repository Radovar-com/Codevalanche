import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { hydrateConversationChatState } from "../../app/studio/_components/containers/studioConversationChatState.ts"

for (const [savedKind, currentKind] of [["refused", "runnable"], ["runnable", "refused"]]) {
  test(`hydration uses one current discovery snapshot (${savedKind} -> ${currentKind})`, () => {
    const saved = { chatModelOptions: [{ id: "saved-model" }], chatModelConnections: [{ status: { kind: savedKind } }],
      chatProviderCatalogs: [{ state: "stale" }], selectedChatModelId: "explicit-preference", chatModelsStatus: "mixed",
      chatModelsFallbackReason: "live_discovery_failed", selectedChatEffort: "high",
    } as unknown as Parameters<typeof hydrateConversationChatState>[0]
    const base = { ...saved, chatModelOptions: [{ id: "current-model" }], chatModelConnections: [{ status: { kind: currentKind } }],
      chatProviderCatalogs: [{ state: "fresh" }], selectedChatModelId: "default", chatModelsStatus: "live", chatModelsFallbackReason: null,
    } as unknown as Parameters<typeof hydrateConversationChatState>[1]
    const result = hydrateConversationChatState(saved, base)
    for (const field of ["chatModelOptions", "chatModelConnections", "chatProviderCatalogs", "chatModelsStatus", "chatModelsFallbackReason"] as const) {
      assert.equal(result[field], base[field], `${field} must come from the same current observation`)
    }
    assert.equal(result.selectedChatModelId, "explicit-preference")
    assert.equal((result as unknown as { selectedChatEffort: string }).selectedChatEffort, "high")
  })
}
