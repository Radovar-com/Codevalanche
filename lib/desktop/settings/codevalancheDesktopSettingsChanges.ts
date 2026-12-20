export type CodevalancheDesktopSettingsChangeKind =
  | "notifications_changed"
  | "profile_changed"
  // Neither provider-shaped nor security-sensitive: changing the interface
  // language or the clock cannot reach a credential, an endpoint or a prompt.
  | "localization_changed"
  | "provider_enabled"
  | "provider_disabled"
  | "provider_added"
  | "provider_removed"
  | "default_provider_changed"
  | "default_model_changed"
  | "endpoint_changed"
  | "secret_changed"
  | "pinned_model_changed"

export type CodevalancheDesktopSettingsChange = {
  readonly kind: CodevalancheDesktopSettingsChangeKind
  readonly providerId?: string
  readonly message: string
}

export type CodevalancheDesktopSettingsChangeSummary = {
  readonly changeCount: number
  readonly providerChangeCount: number
  readonly securitySensitiveChangeCount: number
  readonly messages: ReadonlyArray<string>
}

// Settings PUT keeps catalog rows and existing secret references while applying
// a submitted settings document. Track omitted provider configurations as
// live-only publication metadata so the normalized settings can report the
// removal without persisting audit state into settings.json.
const providerRemovalPublications = new WeakMap<object, readonly string[]>()

export function publishCodevalancheDesktopProviderRemovals(
  settings: object,
  providerIds: readonly string[],
): void {
  const normalizedIds = [...new Set(providerIds.map((providerId) => providerId.trim()).filter(Boolean))]
  if (normalizedIds.length === 0) {
    providerRemovalPublications.delete(settings)
    return
  }
  providerRemovalPublications.set(settings, normalizedIds)
}

export function listPublishedCodevalancheDesktopProviderRemovals(settings: object): readonly string[] {
  return providerRemovalPublications.get(settings) ?? []
}

export function summarizeCodevalancheDesktopSettingsChanges(
  changes: CodevalancheDesktopSettingsChange[],
): CodevalancheDesktopSettingsChangeSummary {
  const providerKinds = new Set<CodevalancheDesktopSettingsChangeKind>([
    "provider_enabled",
    "provider_disabled",
    "provider_added",
    "provider_removed",
    "endpoint_changed",
    "secret_changed",
    "pinned_model_changed",
  ])
  const securitySensitiveKinds = new Set<CodevalancheDesktopSettingsChangeKind>([
    "endpoint_changed",
    "profile_changed",
    "secret_changed",
  ])
  const providerChangeCount = changes.filter((c) => providerKinds.has(c.kind)).length
  const securitySensitiveChangeCount = changes.filter((c) => securitySensitiveKinds.has(c.kind)).length
  return {
    changeCount: changes.length,
    providerChangeCount,
    securitySensitiveChangeCount,
    messages: changes.map((c) => c.message),
  }
}
