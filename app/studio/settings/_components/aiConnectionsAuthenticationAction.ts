import { codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { CodevalancheConfiguredAuthenticationResultSchema } from "../../../../lib/ai/codevalancheConfiguredAuthenticationContracts.ts"
import type { CodevalancheConfiguredConnection } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import type { AiConnectionsOperationOwner } from "./aiConnectionsOperationOwner.ts"
import { createCodevalancheSettingsMessage as message } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

export function createAiConnectionsAuthenticationAction(owner: AiConnectionsOperationOwner, fetchImpl: typeof fetch = codevalancheRouteFetch) {
  return (entry: CodevalancheConfiguredConnection) => owner.observe({ connectionId: entry.connectionId }, async () => {
    const failed = { state: "failed", connectionId: entry.connectionId, message: message("settings.aiConnections.operationFailed") } as const
    if (entry.kind === "api_key" || !entry.managedConfiguration) return failed
    try {
      const response = await fetchImpl(codevalancheRoutePath("/api/codevalanche-desktop/connections/auth-observation"), { method: "POST", cache: "no-store",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ connectionId: entry.connectionId,
          expectedManagedRevision: entry.managedConfiguration.revision, intent: "verify" }) })
      const result = CodevalancheConfiguredAuthenticationResultSchema.safeParse(await response.json())
      return response.ok && result.success && result.data.ok && result.data.connectionId === entry.connectionId
        && result.data.verification?.descriptiveVerificationContext.connectionId === entry.connectionId
        && result.data.verification.descriptiveVerificationContext.providerId === entry.driverId
        && result.data.verification.descriptiveVerificationContext.configRevision === entry.configurationRevision
        && result.data.authentication === "verified" ? { state: "completed", connectionId: entry.connectionId } : failed
    } catch { return failed }
  })
}
