import type { CodevalancheDesktopSettings } from "./codevalancheDesktopSettings.ts"

export type CodevalancheDesktopModelVisibilityChange = { readonly modelId: string; readonly visible: boolean }

function modelVisibilityTargets(providerId: string, modelId: string) {
  // R05: subscription and application API-key connections are independent.
  return [{ providerId, modelId }]
}

/** Settings and the picker share one effective visibility rule. */
export function isCodevalancheDesktopModelHiddenFromSelector(settings: CodevalancheDesktopSettings, providerId: string, modelId: string): boolean {
  return modelVisibilityTargets(providerId, modelId).some(target =>
    settings.providers.find(provider => provider.providerId === target.providerId)?.hiddenModelIds?.includes(target.modelId) === true)
}

/**
 * Apply a single gesture without dropping unknown models or unrelated fields.
 *
 * The gesture applies to every provider's own credential connection.
 * An early return on "id does not start
 * with `<providerId>:`" (2026-09-13 QA lot) made the Settings checkbox a
 * silent no-op for Claude CLI, whose ids are `claude:*` under `anthropic-cli`
 * (reviewer finding B1).
 */
export function applyCodevalancheDesktopModelVisibilityChange(settings: CodevalancheDesktopSettings, providerId: string, change: CodevalancheDesktopModelVisibilityChange): CodevalancheDesktopSettings {
  const targets = modelVisibilityTargets(providerId, change.modelId)
  return { ...settings, providers: settings.providers.map(provider => {
    const target = targets.find(candidate => candidate.providerId === provider.providerId)
    if (!target) return provider
    const hidden = new Set(provider.hiddenModelIds ?? [])
    if (change.visible) hidden.delete(target.modelId)
    else hidden.add(target.modelId)
    return { ...provider, hiddenModelIds: [...hidden] }
  }) }
}
