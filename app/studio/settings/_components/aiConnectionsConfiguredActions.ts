import type { CodevalancheConfiguredConnection } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import type { CodevalancheSettingsTranslationKey } from "../../../../lib/localization/codevalancheSettingsLocaleKeys.ts"
import { createCodevalancheSettingsMessage as message } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import type { createAiConnectionApiActions } from "./aiConnectionApiActions.ts"
import type { createAiConnectionsManagedBrowserActions } from "./aiConnectionsManagedBrowserActions.ts"
import type { AiConnectionsAction, AiConnectionsResult } from "./aiConnectionsUiContracts.ts"

export type AiConnectionsConfiguredActionDependencies = Readonly<{
  api: Pick<ReturnType<typeof createAiConnectionApiActions>, "available" | "deleteAvailable" | "patch" | "remove" | "verify" | "recoverPrepared">
  managed: Pick<ReturnType<typeof createAiConnectionsManagedBrowserActions>, "patch" | "remove" | "startManagedLogin" | "startNativeSetup">
  canReconnect?: (entry: CodevalancheConfiguredConnection) => boolean
  observeAuthentication?: (entry: CodevalancheConfiguredConnection) => Promise<AiConnectionsResult>
  refreshModels?: (entry: CodevalancheConfiguredConnection) => Promise<AiConnectionsResult>
  accountAction?: (entry: CodevalancheConfiguredConnection, action: "device-login" | "refresh-account" | "sign-out") => Promise<AiConnectionsResult>
}>

/** Descriptors only. Constructing this list never starts an operation or writes. */
export function buildAiConnectionsConfiguredActions(entry: CodevalancheConfiguredConnection, dependencies: AiConnectionsConfiguredActionDependencies): readonly AiConnectionsAction[] {
  const { api, managed } = dependencies
  const actions: AiConnectionsAction[] = []
  const base = (id: string, key: CodevalancheSettingsTranslationKey, applies: "now" | "next_run") => ({ id, connectionId: entry.connectionId, label: message(key), applies })
  const hasKey = entry.stateVector.credentialRef !== null && entry.stateVector.credential.saved.state === "saved"
  const currentConfiguration = entry.configurationRevision !== null && entry.stateVector.configuration.freshness === "current"
    && entry.stateVector.configuration.state !== "unsupported_version" && entry.stateVector.configuration.state !== "invalid"
  const canMutateApi = api.available && currentConfiguration && entry.stateVector.mutationState === "idle"
  const canCheckApi = canMutateApi && hasKey && entry.stateVector.activationId !== null && entry.stateVector.freshness === "current"
    && entry.stateVector.credential.loaded.state === "loaded" && entry.stateVector.policy.state === "allowed"
  const configuration = entry.managedConfiguration

  if (entry.kind === "api_key") {
    if (api.available && currentConfiguration && entry.stateVector.mutationState === "prepared") {
      actions.push({ ...base("retry", "settings.aiConnections.retry", "now"), input: "none", run: () => api.recoverPrepared(entry, "retry") })
      actions.push({ ...base("discard", "settings.aiConnections.discard", "now"), input: "none", run: () => api.recoverPrepared(entry, "discard") })
    }
    if (canMutateApi) {
      actions.push({ ...base("rename", "settings.aiConnections.rename", "next_run"), input: "label", initialValue: entry.label,
        run: label => api.patch(entry, { label }, { operation: "preserve" }) })
      actions.push({ ...base("replace-key", hasKey ? "settings.aiConnections.replaceKey" : "settings.aiConnections.apiKey", "now"), input: "secret",
        // Adding a first key opens the key field at once; replacing a working one asks first.
        ...(hasKey ? { description: message("settings.aiConnections.replaceKeyDescription"),
          confirmation: { title: message("settings.aiConnections.replaceKey"), body: message("settings.aiConnections.replaceKeyDescription") } } : {}),
        run: value => api.patch(entry, {}, { operation: "set", value }) })
      if (hasKey) actions.push({ ...base("clear-key", "settings.aiConnections.removeKey", "now"), input: "none",
        description: message("settings.aiConnections.removeKeyDescription"),
        confirmation: { title: message("settings.aiConnections.removeKey"), body: message("settings.aiConnections.removeKeyDescription") },
        run: () => api.patch(entry, {}, { operation: "clear" }) })
      if (entry.stateVector.policy.state === "allowed" || entry.stateVector.policy.state === "disabled") {
        const enabled = entry.stateVector.policy.state === "allowed"
        actions.push({ ...base(enabled ? "disable" : "enable", enabled ? "settings.aiConnections.disableNewRuns" : "settings.aiConnections.enableNewRuns", "next_run"), input: "none",
          run: () => api.patch(entry, { enabledForNewRuns: !enabled }, { operation: "preserve" }) })
      }
    }
    if (canCheckApi) actions.push({ ...base("verify", "settings.aiConnections.verify", "now"), input: "none", purpose: "verify", verificationEffects: ["network"],
      description: message("settings.aiConnections.verifyCatalogEffects"), run: () => api.verify(entry) })
    if (api.deleteAvailable && entry.configurationRevision !== null) actions.push({ ...base("delete", "settings.aiConnections.delete", "now"), input: "none",
      confirmation: { title: message("settings.aiConnections.deleteTitle"), body: message("settings.aiConnections.deleteKeyBody") }, run: () => api.remove(entry) })
  } else {
    if (configuration) {
      actions.push({ ...base("rename", "settings.aiConnections.rename", "next_run"), input: "label", initialValue: entry.label, run: label => managed.patch(entry, { label }) })
      const enabled = configuration.enabledForNewRuns
      actions.push({ ...base(enabled ? "disable" : "enable", enabled ? "settings.aiConnections.disableNewRuns" : "settings.aiConnections.enableNewRuns", "next_run"), input: "none",
        run: () => managed.patch(entry, { enabledForNewRuns: !enabled }) })
      actions.push({ ...base("delete", "settings.aiConnections.delete", "next_run"), input: "none",
        confirmation: { title: message("settings.aiConnections.deleteTitle"),
          body: message(entry.kind === "managed_account" && entry.harnessId === "codex"
            ? "settings.aiConnections.detachCodexProfileBody" : "settings.aiConnections.deleteSubscriptionBody") },
        run: () => managed.remove(entry) })
    }
    const canReconnect = dependencies.canReconnect?.(entry) ?? (entry.stateVector.install.freshness === "current" && ["installed", "update_available"].includes(entry.stateVector.install.state))
    const managedHarness = entry.kind === "managed_account" && (entry.harnessId === "codex" || entry.harnessId === "claude-code") ? entry.harnessId : null
    const source = entry.kind !== "native_account" ? null : entry.driverId === "codex" ? "codex-primary" as const
      : entry.driverId === "anthropic-cli" ? "claude-primary" as const : entry.driverId === "zai-plan" ? "zcode-primary" as const
        : entry.driverId === "gemini" ? "gemini-primary" as const : entry.driverId === "kimi" ? "kimi-primary" as const : null
    if (canReconnect && (managedHarness || source)) actions.push({ ...base("reconnect", "settings.aiConnections.reconnect", "now"), input: "none",
      run: async () => {
        // Bug 13: an older Sign out turned new runs off, and a connection that is off is
        // never observed, so it could not show as signed in again. Signing in turns them
        // back on first (with the revision the page holds), then starts the sign-in.
        if (configuration && !configuration.enabledForNewRuns) await managed.patch(entry, { enabledForNewRuns: true })
        return managedHarness ? managed.startManagedLogin({ harnessId: managedHarness, configuredConnectionId: entry.connectionId })
          : managed.startNativeSetup({ source: source!, intent: source === "zcode-primary" || source === "gemini-primary" ? "setup" : "login", configuredConnectionId: entry.connectionId })
      } })
    const canObserveAuthentication = Boolean(configuration && canReconnect && (managedHarness || source === "codex-primary" || source === "claude-primary"))
    if (canObserveAuthentication && dependencies.observeAuthentication) actions.push({ ...base("verify", "settings.aiConnections.verify", "now"), input: "none", purpose: "verify", verificationEffects: ["network"],
      description: message("settings.aiConnections.verifyAuthenticationEffects"), run: () => dependencies.observeAuthentication!(entry) })
    if (entry.kind === "native_account" && (entry.harnessId === "codex" || entry.harnessId === "claude-code") && dependencies.accountAction) {
      if (entry.harnessId === "codex" && canReconnect) actions.push({ ...base("device-login", "settings.providers.deviceCode", "now"), input: "none",
        run: () => dependencies.accountAction!(entry, "device-login") })
      actions.push({ ...base("refresh-account", "common.refresh", "now"), input: "none", run: () => dependencies.accountAction!(entry, "refresh-account") })
      if (entry.legacyConnectionId || entry.stateVector.credential.saved.state === "saved") actions.push({ ...base("sign-out", "settings.aiConnections.signOut", "now"), input: "none",
        confirmation: { title: message("settings.aiConnections.signOut"), body: message("settings.providers.confirmDisconnect", { account: entry.label, app: entry.harnessId === "codex" ? "Codex" : "Claude Code" }) },
        run: () => dependencies.accountAction!(entry, "sign-out") })
    }
  }
  if (dependencies.refreshModels && entry.driverId !== "kimi" && (entry.kind !== "api_key" || canCheckApi)) actions.push({ ...base("refresh-models", "settings.aiConnections.refreshModels", "now"), input: "none",
    ...(entry.kind === "api_key" ? { description: message("settings.aiConnections.verifyCatalogEffects") } : {}), run: () => dependencies.refreshModels!(entry) })
  return actions
}
