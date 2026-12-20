import {
  buildCodevalancheProviderConnectionChecking,
  buildCodevalancheProviderConnectionDisabled,
  buildCodevalancheProviderConnectionNeedsAuth,
  buildCodevalancheProviderConnectionUnavailable,
  buildCodevalancheProviderConnectionUnknownDriver,
  deriveCodevalancheProviderConnectionStatusFromRuntimeStatus,
  projectCodevalancheProviderConnectionStatusToReadinessStatusWord,
} from "../../ai/codevalancheProviderConnectionStatus.ts"
import { isCodevalancheProviderDriverId } from "../../ai/providerIdentity.ts"
import { getCodevalancheDesktopAiProviderDefinition, listCodevalancheDesktopAiProviders } from "../codevalancheDesktopProviderCatalog.ts"
import { buildCodevalancheDesktopProviderReadinessEntries, getCodevalancheDesktopRuntimeProviderStatus } from "../codevalancheDesktopSettingsReadiness.ts"
import { resolveCodevalancheDesktopProviderActivation } from "./providerSettings.ts"
import type {
  CodevalancheDesktopSettings,
  CodevalancheDesktopRuntimeProviderStatus,
  CodevalancheDesktopProviderReadiness,
  CodevalancheDesktopEffectiveProviderState,
} from "../codevalancheDesktopSettings.ts"

/** Provider IDs that are considered local (no API key required). */
export const LOCAL_PROVIDER_IDS = new Set<string>(
  listCodevalancheDesktopAiProviders()
    .filter((provider) => provider.kind.startsWith("local_"))
    .map((provider) => provider.id),
)
/** Known remote provider IDs. Some use API keys; Codex uses account login. */
export const REMOTE_PROVIDER_IDS = new Set<string>(
  listCodevalancheDesktopAiProviders()
    .filter((provider) => !provider.kind.startsWith("local_"))
    .map((provider) => provider.id),
)
/** Preference order when routing falls back to local providers. */
const LOCAL_PROVIDER_PREFERENCE_ORDER: string[] = ["creator-local", "lmstudio", "openai-compatible-local"]

export function resolveCodevalancheDesktopDefaultProvider(settings: CodevalancheDesktopSettings): string | null {
  const enabledProviders = settings.providers.filter((p) => p.enabled)
  const isRemote = (pid: string) => REMOTE_PROVIDER_IDS.has(pid)
  // 1. Honour an explicit enabled default.
  if (settings.defaultProviderId !== null) {
    if (!isCodevalancheProviderDriverId(settings.defaultProviderId)) return null
    const explicit = enabledProviders.find(
      (p) => p.providerId === settings.defaultProviderId,
    )
    if (explicit) return explicit.providerId
  }
  // 2. Prefer remote first (production quality), then local.
  const remote = enabledProviders.find((p) => isRemote(p.providerId))
  if (remote) return remote.providerId
  for (const pid of LOCAL_PROVIDER_PREFERENCE_ORDER) {
    if (enabledProviders.some((p) => p.providerId === pid)) return pid
  }
  return null
}

export function resolveCodevalancheDesktopDefaultModel(settings: CodevalancheDesktopSettings): string | null {
  if (
    settings.defaultProviderId !== null
    && !isCodevalancheProviderDriverId(settings.defaultProviderId)
  ) {
    return null
  }
  // 1. Explicit override wins unconditionally.
  if (settings.defaultModelId !== null) return settings.defaultModelId
  const providerId = resolveCodevalancheDesktopDefaultProvider(settings)
  if (providerId === null) return null
  // 2. Check for a pinned model on that provider.
  const providerSettings = settings.providers.find((p) => p.providerId === providerId)
  if (providerSettings?.pinnedModelId) return providerSettings.pinnedModelId
  // 3. Local auto-placeholder.
  if (LOCAL_PROVIDER_IDS.has(providerId)) return `${providerId}:local-auto`
  // 4. Remote – no static default.
  return null
}

export function evaluateCodevalancheDesktopProviderReadiness(
  settings: CodevalancheDesktopSettings,
  providerId: string,
  runtimeProviderStatuses: readonly CodevalancheDesktopRuntimeProviderStatus[] = [],
): CodevalancheDesktopProviderReadiness {
  const providerDef = getCodevalancheDesktopAiProviderDefinition(providerId)
  if (!providerDef) {
    const connection = buildCodevalancheProviderConnectionUnknownDriver({
      providerId,
      detail: "This provider is not recognized by the current version of Codevalanche.",
    })
    return {
      providerId,
      label: providerId,
      // Projected from the union. The word cannot drift from the arm.
      status: projectCodevalancheProviderConnectionStatusToReadinessStatusWord(connection),
      isLocal: false,
      requiresSecret: false,
      message: "This provider is not recognized by the current version of Codevalanche.",
      connection,
    }
  }
  const isLocal = providerDef.kind.startsWith("local_")
  const requiresSecret = providerDef.secretRequired
  const label = providerDef.label
  const providerSettings = settings.providers.find((p) => p.providerId === providerId)
  const runtimeStatus = getCodevalancheDesktopRuntimeProviderStatus(providerId, runtimeProviderStatuses)
  const activation = providerSettings
    ? resolveCodevalancheDesktopProviderActivation(providerSettings)
    : providerDef.kind === "remote_subscription" ? "auto" : "disabled"
  if (activation === "disabled") {
    const message = runtimeStatus?.status === "ready" ? runtimeStatus.message : "Provider is disabled."
    const connection = buildCodevalancheProviderConnectionDisabled({
      providerId,
      source: "settings",
      detail: message,
    })
    return {
      providerId,
      label,
      status: projectCodevalancheProviderConnectionStatusToReadinessStatusWord(connection),
      isLocal,
      requiresSecret,
      message,
      authMode: runtimeStatus?.authMode ?? null,
      connection,
    }
  }
  if (requiresSecret && !providerSettings?.secretRef) {
    const message = "Provider requires an API key to be configured."
    const connection = buildCodevalancheProviderConnectionNeedsAuth({
      providerId,
      authMode: "api_key",
      remediation: message,
    })
    return {
      providerId,
      label,
      status: projectCodevalancheProviderConnectionStatusToReadinessStatusWord(connection),
      isLocal,
      requiresSecret,
      message,
      connection,
    }
  }
  if (!runtimeStatus) {
    // Absent evidence is UNKNOWN. The union says so precisely and the legacy
    // word is projected from it, so "unavailable" here is a shadow of
    // `checking/no-evidence` rather than a second, independently-asserted claim.
    const connection = buildCodevalancheProviderConnectionChecking(providerId, "no-evidence")
    return {
      providerId,
      label,
      status: projectCodevalancheProviderConnectionStatusToReadinessStatusWord(connection),
      isLocal,
      requiresSecret,
      message: isLocal
        ? "Live local runtime status is unavailable; refresh Local Models before using this provider."
        : "Live provider credential status is unavailable; reconnect the provider or restart Codevalanche.",
      authMode: null,
      connection,
    }
  }
  // The union is authoritative: an attached connection can deny beyond the
  // legacy status string (stale, contract conflicts) but never grant beyond it.
  const connection = deriveCodevalancheProviderConnectionStatusFromRuntimeStatus(runtimeStatus)
  // Belt and braces on top of the adapter: a `runnable` arm reached from a
  // legacy word that is not "ready" is a contradiction, and the DENYING side
  // wins. Without this the readiness row would publish "ready" off a forged or
  // stale union while the legacy evidence said otherwise.
  const authoritative = connection.kind === "runnable" && runtimeStatus.status !== "ready"
    ? buildCodevalancheProviderConnectionUnavailable({
      providerId,
      code: "connection_status_conflict",
      message: `Attached connection status claims runnable but the legacy status is "${runtimeStatus.status}".`,
    })
    : connection
  return {
    providerId,
    label,
    status: projectCodevalancheProviderConnectionStatusToReadinessStatusWord(authoritative),
    isLocal,
    requiresSecret,
    message: authoritative.kind === "runnable"
      ? runtimeStatus.message || "Provider is ready."
      : runtimeStatus.message,
    authMode: runtimeStatus.authMode ?? null,
    connection: authoritative,
  }
}

export function projectCodevalancheDesktopEffectiveProviderState(
  settings: CodevalancheDesktopSettings,
  readiness: CodevalancheDesktopProviderReadiness,
): CodevalancheDesktopEffectiveProviderState {
  const provider = settings.providers.find((candidate) => candidate.providerId === readiness.providerId)
  const definition = getCodevalancheDesktopAiProviderDefinition(readiness.providerId)
  const activation = provider
    ? resolveCodevalancheDesktopProviderActivation(provider)
    : definition?.kind === "remote_subscription" ? "auto" : "disabled"
  return {
    providerId: readiness.providerId,
    activation,
    configured: provider !== undefined,
    effectiveEnabled: activation === "enabled"
      || (activation === "auto" && readiness.status === "ready"),
    secretConfigured: provider?.secretRef !== undefined,
    readiness,
  }
}

export function resolveCodevalancheDesktopEffectiveProviderState(
  settings: CodevalancheDesktopSettings,
  providerId: string,
  runtimeProviderStatuses: readonly CodevalancheDesktopRuntimeProviderStatus[] = [],
): CodevalancheDesktopEffectiveProviderState {
  return projectCodevalancheDesktopEffectiveProviderState(
    settings,
    evaluateCodevalancheDesktopProviderReadiness(settings, providerId, runtimeProviderStatuses),
  )
}

export function listCodevalancheDesktopProviderReadiness(
  settings: CodevalancheDesktopSettings,
  runtimeProviderStatuses: readonly CodevalancheDesktopRuntimeProviderStatus[] = [],
): CodevalancheDesktopProviderReadiness[] {
  return buildCodevalancheDesktopProviderReadinessEntries(settings, runtimeProviderStatuses).map((p) =>
    resolveCodevalancheDesktopEffectiveProviderState(settings, p.providerId, runtimeProviderStatuses).readiness
  )
}
