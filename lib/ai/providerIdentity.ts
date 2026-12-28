export const CODEVALANCHE_PROVIDER_DRIVER_IDS = [
  "openai",
  "codex",
  "anthropic",
  "anthropic-cli",
  "gemini",
  "deepseek",
  "grok",
  "zai",
  "zai-plan",
  "moonshot",
  "meta",
  "openrouter",
  "creator-local",
  "lmstudio",
  "openai-compatible-local",
  "openai-compatible-cloud",
  "acp",
  "opencode",
  "pi",
  "muse",
] as const

/** Closed identity vocabulary for providers represented in Codevalanche's catalog. */
export type CodevalancheProviderDriverId = (typeof CODEVALANCHE_PROVIDER_DRIVER_IDS)[number]

const CODEVALANCHE_PROVIDER_DRIVER_ID_SET = new Set<string>(CODEVALANCHE_PROVIDER_DRIVER_IDS)

/** Which resolver namespace a registered spelling belongs to. */
export type CodevalancheProviderAliasKind = "persisted" | "model-prefix"

export type CodevalancheProviderDriverAlias = {
  readonly alias: string
  readonly driverId: CodevalancheProviderDriverId
}

export type CodevalancheProviderAliasRegistration = CodevalancheProviderDriverAlias & {
  readonly kind: CodevalancheProviderAliasKind
}

/**
 * THE alias register: the ONE place a non-canonical provider spelling is
 * declared. The per-kind maps the resolvers read and the census
 * (`listCodevalancheProviderDriverAliases`) are all DERIVED from this table at
 * module load — there is no second declaration point.
 *
 * This inversion is the round-4 answer to the round-3 adversarial finding
 * that the census's derivation FROM the maps was itself unpinned: with the
 * maps as the source of truth, killing that derivation silently shrank every
 * census-driven pin's coverage while the resolvers kept learning new aliases.
 * Now the register is the source of truth and every pin reads it directly
 * (`tests/ai-provider-identity.test.mts`, `tests/ai-provider-capability-kernel.test.mts`),
 * so a disconnected derivation leaves the register (which the pins enumerate)
 * disagreeing with the resolvers (which the pins exercise) — RED the moment
 * the divergence exists, not merely when someone re-reads a comment.
 *
 * An alias added here tomorrow is covered by every register-driven pin
 * without anyone editing a test.
 */
export const CODEVALANCHE_PROVIDER_ALIAS_REGISTER: readonly CodevalancheProviderAliasRegistration[] = [
  { alias: "claude-cli", driverId: "anthropic-cli", kind: "persisted" },
  { alias: "claude", driverId: "anthropic-cli", kind: "model-prefix" },
  { alias: "codevalanche-local", driverId: "creator-local", kind: "persisted" },
  { alias: "codevalanche-local", driverId: "creator-local", kind: "model-prefix" },
]

// Register hygiene, fail-closed at module load: a malformed entry throws
// before any consumer can read a register the resolvers cannot honor.
for (const entry of CODEVALANCHE_PROVIDER_ALIAS_REGISTER) {
  if (entry.alias !== entry.alias.trim().toLowerCase()) {
    throw new Error(
      `provider alias ${JSON.stringify(entry.alias)} is not trimmed lowercase: `
      + `the case-insensitive resolvers could never reach it`,
    )
  }
  if (CODEVALANCHE_PROVIDER_DRIVER_ID_SET.has(entry.alias)) {
    throw new Error(
      `provider alias ${JSON.stringify(entry.alias)} shadows a canonical driver id: `
      + `the canonical check runs first in every resolver, so the entry is dead`,
    )
  }
  if (!CODEVALANCHE_PROVIDER_DRIVER_ID_SET.has(entry.driverId)) {
    throw new Error(
      `provider alias ${JSON.stringify(entry.alias)} names an unregistered driver `
      + JSON.stringify(entry.driverId),
    )
  }
}

function deriveCodevalancheProviderAliasMapOfKind(
  kind: CodevalancheProviderAliasKind,
): ReadonlyMap<string, CodevalancheProviderDriverId> {
  const map = new Map<string, CodevalancheProviderDriverId>()
  for (const entry of CODEVALANCHE_PROVIDER_ALIAS_REGISTER) {
    if (entry.kind !== kind) continue
    if (map.has(entry.alias)) {
      throw new Error(
        `provider alias ${JSON.stringify(entry.alias)} is registered twice as ${kind}`,
      )
    }
    map.set(entry.alias, entry.driverId)
  }
  return map
}

const PERSISTED_PROVIDER_ALIASES = deriveCodevalancheProviderAliasMapOfKind("persisted")
const MODEL_PROVIDER_PREFIX_ALIASES = deriveCodevalancheProviderAliasMapOfKind("model-prefix")

export function isCodevalancheProviderDriverId(value: unknown): value is CodevalancheProviderDriverId {
  return typeof value === "string" && CODEVALANCHE_PROVIDER_DRIVER_ID_SET.has(value)
}

/** Resolve only persisted row/default aliases. Model prefixes are intentionally separate. */
export function resolveCodevalanchePersistedProviderDriverId(value: string): CodevalancheProviderDriverId | null {
  const trimmed = value.trim()
  if (isCodevalancheProviderDriverId(trimmed)) return trimmed
  return PERSISTED_PROVIDER_ALIASES.get(trimmed) ?? null
}

/** Resolve the provider selected by a qualified model id without inventing a fallback. */
export function resolveCodevalancheModelProviderDriverId(modelId: string): CodevalancheProviderDriverId | null {
  const trimmed = modelId.trim()
  const separatorIndex = trimmed.indexOf(":")
  if (separatorIndex <= 0) return null
  const prefix = trimmed.slice(0, separatorIndex)
  if (isCodevalancheProviderDriverId(prefix)) return prefix
  const aliasPrefix = prefix.toLowerCase()
  return MODEL_PROVIDER_PREFIX_ALIASES.get(aliasPrefix) ?? null
}

/**
 * Resolve a driver id from any registered spelling: canonical, persisted alias
 * or model prefix alias. Matching is case-insensitive, which is already how the
 * prefix stripper and the text-model resolver read the same value; the two
 * resolvers above keep their stricter readings for their existing callers.
 */
export function resolveCodevalancheProviderDriverAlias(value: string): CodevalancheProviderDriverId | null {
  const normalized = value.trim().toLowerCase()
  if (isCodevalancheProviderDriverId(normalized)) return normalized
  return (
    MODEL_PROVIDER_PREFIX_ALIASES.get(normalized)
    ?? PERSISTED_PROVIDER_ALIASES.get(normalized)
    ?? null
  )
}

/**
 * THE alias census: every non-canonical spelling the register declares, paired
 * with the driver THE RESOLVER actually answers for it. The population comes
 * from `CODEVALANCHE_PROVIDER_ALIAS_REGISTER` — the same table the resolver maps
 * are derived from — and the pairing consults
 * `resolveCodevalancheProviderDriverAlias` per entry rather than re-deriving
 * precedence, so the census reports the door's own live behavior.
 *
 * A registered alias the resolver no longer answers is a DIVERGENCE (an alias
 * map stopped reading the register); the census throws instead of silently
 * delisting the entry, because a quietly shrunken census is exactly how the
 * round-3 review lost every alias pin's coverage at once.
 *
 * Tests and tooling that need "every registered spelling" MUST enumerate the
 * register (or this census, pinned equal to it) instead of generating a
 * matrix by mutating the canonical id: a generated matrix contains only the
 * spellings its author already imagined, and the 2026-08-05 adversarial
 * review proved the real aliases walked straight past exactly such a matrix
 * while a billed turn's tokens were lost.
 */
export function listCodevalancheProviderDriverAliases(): readonly CodevalancheProviderDriverAlias[] {
  const byAlias = new Map<string, CodevalancheProviderDriverId>()
  for (const { alias } of CODEVALANCHE_PROVIDER_ALIAS_REGISTER) {
    if (byAlias.has(alias)) continue
    const driverId = resolveCodevalancheProviderDriverAlias(alias)
    if (driverId === null) {
      throw new Error(
        `registered provider alias ${JSON.stringify(alias)} does not resolve: `
        + `an alias map stopped reading the register`,
      )
    }
    byAlias.set(alias, driverId)
  }
  return [...byAlias].map(([alias, driverId]) => ({ alias, driverId }))
}

/** Remove only a registered provider prefix while preserving the model suffix byte-for-byte. */
export function stripCodevalancheModelProviderPrefix(modelId: string): string {
  const trimmed = modelId.trim()
  const separatorIndex = trimmed.indexOf(":")
  if (separatorIndex <= 0) return trimmed
  const normalizedPrefix = trimmed.slice(0, separatorIndex).toLowerCase()
  if (
    isCodevalancheProviderDriverId(normalizedPrefix)
    || MODEL_PROVIDER_PREFIX_ALIASES.has(normalizedPrefix)
  ) {
    return trimmed.slice(separatorIndex + 1)
  }
  return trimmed
}
