import { isSupportedCodevalancheDesktopSettingsSchemaVersion } from "./codevalancheDesktopSettings.ts"

export const UNSUPPORTED_SETTINGS_SCHEMA = "settings_schema_unsupported"

// Missing or blank declarations still go through normal validation. A declared
// format we cannot interpret is never a reason to replace the user's file.
export function hasUnsupportedSettingsSchema(value: unknown): boolean {
  if (!value || typeof value !== "object" || !("schemaVersion" in value)) return false
  const version = value.schemaVersion
  return typeof version === "number" || (typeof version === "string" && version.trim() !== ""
    && !isSupportedCodevalancheDesktopSettingsSchemaVersion(version))
}
