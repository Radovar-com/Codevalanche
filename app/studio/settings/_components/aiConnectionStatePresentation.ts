import type { CodevalancheConfiguredConnection } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import type { CodevalancheSettingsTranslationKey } from "../../../../lib/localization/codevalancheSettingsLocaleKeys.ts"
import type { AiConnectionsDisplay } from "./aiConnectionsUiContracts.ts"

const STATE_KEYS: Readonly<Record<string, CodevalancheSettingsTranslationKey>> = Object.fromEntries([
  "draft", "saved", "invalid", "unsupported_version", "unknown", "absent", "preparing", "installed", "incompatible",
  "update_available", "failed", "not_required", "missing", "pending", "authenticated", "expired", "not_loaded",
  "discovered", "fallback", "user_declared", "checking", "verified", "inconclusive", "allowed",
  "disabled", "disabled_for_project", "revoked", "account_restricted", "temporarily_unavailable", "degraded", "loaded",
].map(state => [state, ("settings.aiConnections.state." + state) as CodevalancheSettingsTranslationKey]))
const FACETS: Readonly<Record<string, CodevalancheSettingsTranslationKey>> = {
  catalog: "settings.aiConnections.facet.catalog", authentication: "settings.aiConnections.facet.authentication", execution: "settings.aiConnections.facet.execution",
}
const stateKey = (state: string) => STATE_KEYS[state] ?? "settings.aiConnections.state.unknown"

/**
 * Finite per-instance copy only. No peer aggregation, raw sentence, credential or account parser.
 * Owner, 4 Nov 2026: a connection is installed, signed in or not. No "Not verified" and no "Out of date":
 * an observation that is old or was never made is shown as "Not observed", never as a fault.
 */
export function describeAiConnectionState(entry: CodevalancheConfiguredConnection) {
  const vector = entry.stateVector
  const statusAxis = vector.policy.state !== "allowed" && vector.policy.state !== "unknown" ? vector.policy
    : ["absent", "preparing", "incompatible", "failed"].includes(vector.install.state) ? vector.install
      : ["missing", "pending", "expired"].includes(vector.auth.state) ? vector.auth
        : vector.credential.saved.state === "missing" ? vector.credential.saved
          : vector.probe
  const axes = [
    ["configuration", vector.configuration], ["installation", vector.install], ["authentication", vector.auth],
    ["catalogState", vector.catalog], ["verification", vector.probe], ["policy", vector.policy],
    ["credentialSaved", vector.credential.saved], ["credentialLoaded", vector.credential.loaded],
  ] as const
  return {
    statusKey: entry.externalAgent?.unavailableReason === "sandbox_unavailable" ? "settings.aiConnections.museSandboxUnavailable" as const : stateKey(statusAxis.state),
    savedUntested: vector.probe.state === "untested" && vector.configuration.state === "saved",
    axes: axes.map(([label, axis]) => ({ labelKey: ("settings.aiConnections." + label) as CodevalancheSettingsTranslationKey,
      stateKey: stateKey(axis.state) })),
    facetKey: entry.verification?.receipt.facet ? FACETS[entry.verification.receipt.facet] ?? null : null,
  }
}

export function aiConnectionTitle(entry: CodevalancheConfiguredConnection, display: Pick<AiConnectionsDisplay, "providerName">) {
  // A key saved through the old provider-keyed path is named after its provider id ("deepseek"); that is no name.
  const label = entry.label.trim()
  const name = label && label !== entry.driverId ? label : display.providerName
  if (entry.driverId === "anthropic-cli" && name === "Claude Code") return "Claude"
  if (entry.driverId === "codex" && name === "OpenAI Codex") return "Codex"
  return name
}
