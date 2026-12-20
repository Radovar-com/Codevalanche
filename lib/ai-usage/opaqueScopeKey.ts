import { Buffer } from "node:buffer"

/**
 * Encodes an opaque identifier without folding case or punctuation. Hex is
 * intentionally used instead of a sanitized slug because environment names
 * and Windows file paths otherwise alias distinct tenant/workspace scopes.
 */
export function encodeOpaqueScopeKey(value: string): string {
  const normalized = value.trim().normalize("NFC")
  return `V1_${Buffer.from(normalized, "utf8").toString("hex").toUpperCase() || "EMPTY"}`
}

export function workspaceBudgetEnvironmentCandidates(input: {
  prefix: string
  tenantId: string
  workspaceId: string
}): string[] {
  const canonicalTenant = encodeOpaqueScopeKey(input.tenantId)
  const canonicalWorkspace = encodeOpaqueScopeKey(input.workspaceId)
  const legacyTenant = legacyUnambiguousSlugSuffix(input.tenantId)
  const legacyWorkspace = legacyUnambiguousSlugSuffix(input.workspaceId)
  return unique([
    `${input.prefix}_${canonicalTenant}_${canonicalWorkspace}`,
    legacyTenant && legacyWorkspace
      ? `${input.prefix}_${legacyTenant}_${legacyWorkspace}`
      : null,
    `${input.prefix}_${canonicalTenant}`,
    legacyTenant ? `${input.prefix}_${legacyTenant}` : null,
    input.prefix,
  ])
}

function legacyUnambiguousSlugSuffix(value: string): string | null {
  const normalized = value.trim()
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(normalized)) return null
  return normalized.toUpperCase().replaceAll("-", "_")
}

function unique(values: Array<string | null>): string[] {
  return [...new Set(values.filter((value): value is string => value !== null))]
}
