import type { CodevalancheConfiguredConnection } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import { createCodevalancheSettingsMessage as message } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import type { AiProviderFamiliesSectionProviderSave } from "./aiConnectionsSettingsTypes.ts"
import type { AiConnectionsResult } from "./aiConnectionsUiContracts.ts"

/** The parts of a Settings provider row a route switch has to carry unchanged. */
export type AiConnectionsApiKeyRouteRow = {
  readonly providerId: string
  readonly enabled: boolean
  readonly isReadOnly?: boolean
  readonly endpointValue: string
  readonly secretRefName: string
  readonly pinnedModelId: string
  readonly modelVisibilityOptions: readonly { readonly id: string; readonly visible: boolean }[]
}

type Dependencies = {
  readonly rows: () => readonly AiConnectionsApiKeyRouteRow[] | undefined
  readonly entries: () => readonly CodevalancheConfiguredConnection[]
  readonly save: (change: AiProviderFamiliesSectionProviderSave) => Promise<void>
}

export function apiKeyChatUnavailable(driverId: string): boolean {
  return driverId === "meta" || driverId === "openai-compatible-cloud"
}

/** The compatible cloud API has no provider route: it only ever runs by its own instance. */
const routed = (providerId: string) => providerId !== "openai-compatible-cloud"

function change(row: AiConnectionsApiKeyRouteRow, enabled: boolean): AiProviderFamiliesSectionProviderSave {
  return { providerId: row.providerId, enabled, baseUrlOverride: row.endpointValue,
    // A provider route that needs a key is refused without a reference to one. The key
    // itself stays in the shell's store; this names the provider's own stored secret.
    secretName: row.secretRefName || "codevalanche-secret://" + row.providerId, pinnedModelId: row.pinnedModelId,
    hiddenModelIds: row.modelVisibilityOptions.filter(model => !model.visible).map(model => model.id) }
}

/**
 * Owner, 2 Nov 2026 (cloud test 1.1.10): a key saved and verified in Your AIs
 * never reached the composer, which kept saying no AI was connected. The
 * provider's route in Settings stayed off: only sign-ins and ACP agents
 * switched theirs on. The route now follows proof: a key the provider accepted
 * switches its route on (a refused key does not), and removing the provider's
 * last key switches it off again.
 */
export function withAiConnectionsApiKeyRoute(dependencies: Dependencies) {
  const row = (providerId: string) => dependencies.rows()?.find(candidate => candidate.providerId === providerId && !candidate.isReadOnly)
  const switching = new Set<string>()
  /** True when the route already is, or now is, as asked; false when Settings refused the write. */
  async function switchRoute(providerId: string, enabled: boolean): Promise<boolean> {
    const target = routed(providerId) ? row(providerId) : undefined
    if (!target || target.enabled === enabled || switching.has(providerId)) return true
    switching.add(providerId)
    try { await dependencies.save(change(target, enabled)); return true } catch { return false } finally { switching.delete(providerId) }
  }
  return {
    /** Verification alone cannot enable a provider without a chat transport. */
    async reconcile(): Promise<void> {
      const verified = new Set(dependencies.entries().filter(entry => entry.kind === "api_key"
        && !apiKeyChatUnavailable(entry.driverId) && entry.stateVector.probe.state === "verified"
        && entry.stateVector.credential.saved.state === "saved" && entry.stateVector.policy.state === "allowed").map(entry => entry.driverId))
      for (const providerId of verified) await switchRoute(providerId, true)
    },
    async afterRemove(entry: CodevalancheConfiguredConnection, result: AiConnectionsResult): Promise<AiConnectionsResult> {
      if (result.state !== "completed" || entry.kind !== "api_key") return result
      const keyed = dependencies.entries().some(other => other.connectionId !== entry.connectionId && other.kind === "api_key"
        && other.driverId === entry.driverId && other.stateVector.credential.saved.state === "saved")
      // The key is gone either way; a route Settings refused to switch off is said, not hidden.
      return keyed || await switchRoute(entry.driverId, false) ? result : { ...result, message: message("settings.dialog.providerSyncFailed") }
    },
  }
}
