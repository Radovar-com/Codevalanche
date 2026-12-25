import { CodevalancheManagedConnectionConfigurationResultSchema } from "../../../../lib/ai/codevalancheManagedConnectionConfigurationContracts.ts"
import { validateCodevalancheDesktopProviderBaseUrlOverride } from "../../../../lib/desktop/codevalancheDesktopProviderEndpointPolicy.ts"
import type { CodevalancheDesktopSettingsProviderRow } from "../../_components/codevalancheDesktopSettingsPanelModel.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { studioRequest } from "../../../../lib/client-runtime/studioRequest.ts"
import { createCodevalancheSettingsMessage as message } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import type { AiProviderFamiliesSectionProviderSave } from "./AiProviderFamiliesSection.tsx"
import type { AiConnectionsOperationOwner, AiConnectionsOwnedCompletion } from "./aiConnectionsOperationOwner.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

/** The existing Settings writer remains the endpoint/configuration authority. */
export function createAiConnectionsLocalAction(input: {
  owner: AiConnectionsOperationOwner; save: (value: AiProviderFamiliesSectionProviderSave) => Promise<void>; fetchImpl?: typeof fetch
}) {
  const failed = (): AiConnectionsOwnedCompletion => ({ state: "failed", connectionId: null, message: message("settings.aiConnections.operationFailed") })
  // A deleted local server comes back under the same id (one per kind), so adding it again re-attaches it. Without
  // that, the add was dropped as belonging to the deleted one: saved, but missing from the list until a restart.
  return (row: CodevalancheDesktopSettingsProviderRow, endpoint: string, label: string) => input.owner.run({ offerId: `local:${row.providerId}`, allowReattach: true }, async () => {
    if (!["creator-local", "lmstudio", "openai-compatible-local"].includes(row.providerId)
      || validateCodevalancheDesktopProviderBaseUrlOverride(row.providerId, endpoint)) return failed()
    let url: URL
    try { url = new URL(endpoint) } catch { return failed() }
    if (url.username || url.password || url.hash || url.search) return failed()
    try {
      await input.save({ providerId: row.providerId, enabled: true, baseUrlOverride: endpoint,
        secretName: row.secretRefName, pinnedModelId: row.pinnedModelId,
        hiddenModelIds: row.modelVisibilityOptions.filter(model => !model.visible).map(model => model.id) })
    } catch { return failed() }
    const request = { action: "configure_local", slot: row.providerId, requestId: globalThis.crypto.randomUUID(), ...(label ? { label } : {}) }
    // Retained recovery owns only this idempotent metadata intent, never endpoint writes or credentials.
    const publish = async (): Promise<AiConnectionsOwnedCompletion> => {
      try {
        const response = await studioRequest(codevalancheRoutePath("/api/codevalanche-desktop/connections/configuration"), {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request), cache: "no-store",
          fetchImpl: input.fetchImpl, timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, parse: "none",
        })
        const parsed = CodevalancheManagedConnectionConfigurationResultSchema.safeParse(await response.response?.json())
        if (!parsed.success || !response.ok) return parsed.success && !parsed.data.ok ? failed()
          : { state: "pending", connectionId: null, retryOwned: publish }
        return parsed.data.ok ? { state: "completed", connectionId: parsed.data.configuredConnectionId, connectionEffect: "reattach_managed",
          message: message("settings.aiConnections.savedUntested") } : failed()
      } catch { return { state: "pending", connectionId: null, retryOwned: publish } }
    }
    return publish()
  })
}
