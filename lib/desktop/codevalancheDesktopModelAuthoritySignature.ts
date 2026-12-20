import type { CodevalancheDesktopSettings } from "./codevalancheDesktopSettings.ts"

/**
 * The settings fields the model list is actually derived from - the "model
 * authority" of a settings document.
 *
 * The settings file carries two dozen top-level keys: the terminal font, the
 * diff view, the git branch prefix, the interface language, the power profile,
 * the companion sprite. None of them can change which model rows exist, which
 * connection can run them, or which one is the default. Only these seven can.
 *
 * Settings already computed exactly this list to decide whether a save changed
 * the model authority (`modelAuthorityChanged` on the settings-changed event);
 * the models route keyed its response cache on the WHOLE document instead, so
 * writing an unrelated preference retired a good answer and made the composer
 * pay for another provider sweep. Both sides now read this one definition, so
 * they cannot drift apart: a field added here invalidates the route's cache and
 * fires the renderer's reload in the same change.
 */
const CODEVALANCHE_DESKTOP_MODEL_AUTHORITY_SETTINGS_FIELDS = [
  "providers",
  "providerOrder",
  "routingPolicy",
  "defaultProviderId",
  "defaultModelId",
  "localAiRoleDefaults",
  "localAiCodingModelIds",
] as const

export type CodevalancheDesktopModelAuthoritySettings = Partial<
  Pick<CodevalancheDesktopSettings, (typeof CODEVALANCHE_DESKTOP_MODEL_AUTHORITY_SETTINGS_FIELDS)[number] | "defaultModelPreference">
>

/**
 * A stable string that changes when, and only when, the part of a settings
 * document the model list is derived from changes. Missing optional fields
 * normalize to `null` so a legacy file and a file that spells the default
 * explicitly produce the same signature.
 */
export function buildCodevalancheDesktopModelAuthoritySignature(
  settings: CodevalancheDesktopModelAuthoritySettings | null | undefined,
): string {
  if (!settings) return JSON.stringify(null)
  const fields: unknown[] = CODEVALANCHE_DESKTOP_MODEL_AUTHORITY_SETTINGS_FIELDS.map((field) => settings[field] ?? null)
  if (settings.defaultModelPreference !== undefined) fields.push(settings.defaultModelPreference)
  return JSON.stringify(fields)
}
