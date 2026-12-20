import { assertCodevalancheLegacyModelWrite, assertCodevalancheModelPreferenceWrite, mergeCodevalancheStoredModelPreference } from "../ai/codevalancheModelPreference.ts"
import { resolveCodevalanchePersistedProviderDriverId } from "../ai/providerIdentity.ts"
import type { CodevalancheDesktopSettings } from "./codevalancheDesktopSettings.ts"

/** Fresh-write policy belongs at PUT, before tolerant upcast can change bytes. */
export function assertCodevalancheDesktopSettingsModelPreferenceWrite(current: CodevalancheDesktopSettings, incoming: CodevalancheDesktopSettings): void {
  assertCodevalancheLegacyModelWrite(incoming.defaultModelId, current.defaultModelId)
  assertCodevalancheModelPreferenceWrite(incoming.defaultModelPreference)
  mergeCodevalancheDesktopDefaultModelPreference(current, incoming)
  for (const row of incoming.providers) {
    if (!row || typeof row !== "object" || typeof row.providerId !== "string") continue
    const id = resolveCodevalanchePersistedProviderDriverId(row.providerId) ?? row.providerId
    const previous = current.providers.find((provider) => provider.providerId === id)
    assertCodevalancheLegacyModelWrite(row.pinnedModelId, previous?.pinnedModelId)
    assertCodevalancheModelPreferenceWrite(row.pinnedModelPreference)
    mergeCodevalancheDesktopPinnedModelPreference(previous, row)
  }
}

export function mergeCodevalancheDesktopDefaultModelPreference(current: CodevalancheDesktopSettings, incoming: CodevalancheDesktopSettings) {
  const selection = mergeCodevalancheStoredModelPreference({ currentModelId: current.defaultModelId, currentPreference: current.defaultModelPreference, modelId: incoming.defaultModelId, preference: incoming.defaultModelPreference })
  return { defaultModelId: selection.modelId ?? null, ...(selection.preference !== undefined ? { defaultModelPreference: selection.preference } : {}) }
}

export function mergeCodevalancheDesktopPinnedModelPreference(current: CodevalancheDesktopSettings["providers"][number] | undefined, incoming: CodevalancheDesktopSettings["providers"][number]) {
  const selection = mergeCodevalancheStoredModelPreference({ currentModelId: current?.pinnedModelId, currentPreference: current?.pinnedModelPreference, modelId: incoming.pinnedModelId, preference: incoming.pinnedModelPreference })
  return { pinnedModelId: selection.modelId || undefined, ...(selection.preference !== undefined ? { pinnedModelPreference: selection.preference } : {}) }
}
