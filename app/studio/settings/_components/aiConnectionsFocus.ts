import type { CodevalancheConfiguredConnection } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import type { CodevalancheProviderSettingsFocusTarget } from "../../_components/codevalancheProviderSettingsFocus.ts"
import { resolveProviderBrandId } from "../../../../lib/ui/provider-brand-identity.ts"
import { isCodevalancheProviderDriverId } from "../../../../lib/ai/providerIdentity.ts"

/** View navigation only. The configured UUID still comes from the canonical inventory. */
export const AI_CONNECTIONS_FOCUS_VIEW_EVENT = "codevalanche-ai-connections-focus-view"

export function resolveAiConnectionsFocus(entries: readonly CodevalancheConfiguredConnection[], target: CodevalancheProviderSettingsFocusTarget) {
  return entries.find(entry => (entry.kind === "managed_account" || entry.kind === "native_account")
    && isCodevalancheProviderDriverId(entry.driverId) && resolveProviderBrandId(entry.driverId) === target.family
    && (entry.profileId ?? "default") === target.peerId)?.connectionId ?? null
}
