import { normalizeCodevalancheDesktopLocalModelId } from "./providerSettings.ts"

/*
 * No `vision` role: local image input is descoped (see
 * `codevalancheDesktopLocalAiCatalog.ts`). A persisted
 * `localAiRoleDefaults.vision` from an older install is dropped by
 * `normalizeCodevalancheDesktopLocalAiRoleDefaults`'s allow-list below, so no data
 * migration is needed.
 */
export type CodevalancheDesktopLocalAiRole =
  | "coder"
  | "architect"
  | "quick"
  | "product"
export type CodevalancheDesktopLocalAiRoleDefaults = Partial<Record<CodevalancheDesktopLocalAiRole, string>>

export function normalizeCodevalancheDesktopLocalAiRoleDefaults(
  input: unknown,
): CodevalancheDesktopLocalAiRoleDefaults {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {}
  const raw = input as Record<string, unknown>
  const roles: CodevalancheDesktopLocalAiRole[] = ["coder", "architect", "quick", "product"]
  const defaults: CodevalancheDesktopLocalAiRoleDefaults = {}
  for (const role of roles) {
    const value = raw[role]
    if (typeof value !== "string") continue
    const trimmed = value.trim()
    if (trimmed.length > 0) defaults[role] = normalizeCodevalancheDesktopLocalModelId(trimmed)
  }
  return defaults
}
