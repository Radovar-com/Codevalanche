/**
 * The kernel's bound registry: which provider families have migrated onto the
 * SPI, and what answers the ones that have not.
 *
 * Authority order is fixed and recorded on every decision:
 *   1. `provider-spi`    — a family that implements the SPI.
 *   2. `legacy-catalog`  — the desktop provider catalog's declaration rows,
 *                          which are still the only declaration the other
 *                          families have.
 * A driver named by neither is DENIED as `unknown-provider`. There is no third
 * arm and no default-available arm. On the parser door the same closed order
 * reads: unregistered spelling -> `unknown-provider`, registered but
 * unmigrated family -> `unmigrated-provider`, migrated -> the family's parser.
 *
 * The `legacy-catalog` source is not a fallback in the forbidden sense: it does
 * not silently substitute for a migrated answer. Its provenance is stamped on
 * the decision, so a caller (and a test) can see exactly which families are
 * still unmigrated.
 *
 * Browser-safe: every module reached from here is free of Node built-ins.
 */

import {
  getCodevalancheDesktopAiProviderDefinition,
} from "../desktop/codevalancheDesktopProviderCatalog.ts"
import {
  decideCodevalancheProviderCapability,
  resolveCodevalancheProviderCapabilityDriverId,
  runCodevalancheProviderUsageParser,
  type CodevalancheProviderCapabilityDeclarationSource,
  type CodevalancheProviderCapabilityDecision,
  type CodevalancheProviderCapabilitySpi,
  type CodevalancheProviderUsageParseInput,
  type CodevalancheProviderUsageParseResult,
} from "./codevalancheProviderCapabilityKernel.ts"
import { ANTHROPIC_CAPABILITY_SPI } from "./providers/anthropicCapabilitySpi.ts"
import { CLAUDE_CLI_CAPABILITY_SPI } from "./providers/claudeCliCapabilitySpi.ts"
import { CODEVALANCHE_LOCAL_CAPABILITY_SPI } from "./providers/codevalancheLocalCapabilitySpi.ts"
import { GEMINI_CAPABILITY_SPI } from "./providers/geminiCapabilitySpi.ts"
import { GROK_CAPABILITY_SPI } from "./providers/grokCapabilitySpi.ts"
import {
  LMSTUDIO_CAPABILITY_SPI,
  OPENAI_COMPATIBLE_LOCAL_CAPABILITY_SPI,
} from "./providers/localOpenAiCompatibleCapabilitySpi.ts"
import { META_CAPABILITY_SPI } from "./providers/metaCapabilitySpi.ts"
import { MOONSHOT_CAPABILITY_SPI } from "./providers/moonshotCapabilitySpi.ts"
import { OPENAI_CAPABILITY_SPI } from "./providers/openAiCapabilitySpi.ts"
import { ZAI_CAPABILITY_SPI } from "./providers/zaiCapabilitySpi.ts"
import { isCodevalancheProviderDriverId, type CodevalancheProviderDriverId } from "./providerIdentity.ts"

/**
 * Families migrated onto the SPI, in registry order: Moonshot (tranche 1),
 * Gemini (2), Grok (3), Z.ai (4), the Anthropic family (5), the Claude CLI
 * (6), OpenAI (7), Codevalanche Local (8), LM Studio (9) and the generic local
 * OpenAI-compatible driver (10). Tranches 4-6 arrived from a sibling
 * subscription's lanes and were reconciled here to this union.
 *
 * Drivers without a dedicated SPI still use catalog-derived capabilities.
 * This is separate from execution availability: DeepSeek has a registered
 * text runtime in providers/registry.ts even though its capabilities remain
 * catalog-derived. ZCode's subscription runtime reports usage as unavailable;
 * its catalog fallback must preserve that absence.
 */
export const CODEVALANCHE_PROVIDER_CAPABILITY_SPIS: readonly CodevalancheProviderCapabilitySpi[] = [
  MOONSHOT_CAPABILITY_SPI,
  GEMINI_CAPABILITY_SPI,
  GROK_CAPABILITY_SPI,
  ZAI_CAPABILITY_SPI,
  ANTHROPIC_CAPABILITY_SPI,
  CLAUDE_CLI_CAPABILITY_SPI,
  OPENAI_CAPABILITY_SPI,
  CODEVALANCHE_LOCAL_CAPABILITY_SPI,
  LMSTUDIO_CAPABILITY_SPI,
  OPENAI_COMPATIBLE_LOCAL_CAPABILITY_SPI,
  // Meta (tranche 11) declares its SPI in the same commit that adds its
  // runtime, so this family is never half-registered the way the earlier ones
  // were: there is no window in which the catalog knows a driver the kernel
  // does not.
  META_CAPABILITY_SPI,
]

/**
 * The ONE reader of the SPI register, and the register's ONLY reachable form.
 *
 * The backing map lives in this closure so no other line of this module — or
 * a future edit to it — can key a lookup on anything but a RESOLVED driver
 * id: there is no `SPI_BY_DRIVER_ID.get(...)` to reach for. The parameter
 * type makes a raw-string key a compile error, and because types are erased
 * at runtime, the reader also refuses a non-canonical key with a THROW rather
 * than a quiet miss. The round-3 review proved why the quiet miss is the
 * dangerous shape: a lookup keyed on `rawDriverId.trim().toLowerCase()` keeps
 * the resolution receipt honest and every suite green at HEAD, then silently
 * drops every aliased spelling's tokens the day an alias-bearing family
 * migrates. A throw here is fail-closed, not fail-crashed: the capability
 * door converts source throws into `denied`/`resolver-error` (kernel gate 3),
 * and correct code cannot reach the throw at all — resolution precedes every
 * read.
 */
const readCodevalancheProviderSpiRegister: (
  driverId: CodevalancheProviderDriverId,
) => CodevalancheProviderCapabilitySpi | null = (() => {
  const spiByDriverId = new Map<CodevalancheProviderDriverId, CodevalancheProviderCapabilitySpi>(
    CODEVALANCHE_PROVIDER_CAPABILITY_SPIS.map((spi) => [spi.driverId, spi]),
  )
  return (driverId) => {
    if (!isCodevalancheProviderDriverId(driverId)) {
      throw new Error(
        `codevalanche provider SPI register keyed with a non-canonical driver id: `
        + `${JSON.stringify(driverId)}. Every reader must key on the output of `
        + `resolveCodevalancheProviderCapabilityDriverId — a raw spelling here is the `
        + `alias asymmetry that made MOONSHOT grant chat while dropping every `
        + `token of the same turn.`,
      )
    }
    return spiByDriverId.get(driverId) ?? null
  }
})()

/** Driver ids that answer from a migrated SPI, in registry order. */
export function listCodevalancheProviderCapabilitySpiDriverIds(): readonly CodevalancheProviderDriverId[] {
  return CODEVALANCHE_PROVIDER_CAPABILITY_SPIS.map((spi) => spi.driverId)
}

type CodevalancheProviderCapabilitySpiLookup =
  /** The spelling is not registered with the identity registry at all. */
  | { readonly outcome: "unknown-provider"; readonly driverId: null; readonly spi: null }
  /** A registered driver whose family has not migrated onto the SPI. */
  | {
      readonly outcome: "unmigrated-provider"
      readonly driverId: CodevalancheProviderDriverId
      readonly spi: null
    }
  /** A registered driver answered by its migrated SPI. */
  | {
      readonly outcome: "migrated"
      readonly driverId: CodevalancheProviderDriverId
      readonly spi: CodevalancheProviderCapabilitySpi
    }

/**
 * The ONE SPI lookup. Every reader of the SPI register goes through here so
 * the parser door and the capability door normalize a raw driver id
 * identically: resolve first, then read the register with the RESOLVED id —
 * `readCodevalancheProviderSpiRegister` refuses anything else.
 *
 * The lookup answers with its RESOLUTION, not just with an SPI-or-null: "this
 * spelling is not registered" and "this family has not migrated" used to
 * collapse into the same null, which made a door that quietly stopped
 * resolving registered aliases indistinguishable from an unmigrated family —
 * exactly the defect class the shared normalizer exists to prevent.
 */
function lookupCodevalancheProviderCapabilitySpi(
  rawDriverId: string,
): CodevalancheProviderCapabilitySpiLookup {
  const driverId = resolveCodevalancheProviderCapabilityDriverId(rawDriverId)
  if (driverId === null) return { outcome: "unknown-provider", driverId: null, spi: null }
  const spi = readCodevalancheProviderSpiRegister(driverId)
  if (spi === null) return { outcome: "unmigrated-provider", driverId, spi: null }
  return { outcome: "migrated", driverId, spi }
}

export function getCodevalancheProviderCapabilitySpi(
  driverId: string,
): CodevalancheProviderCapabilitySpi | null {
  return lookupCodevalancheProviderCapabilitySpi(driverId).spi
}

const PROVIDER_SPI_SOURCE: CodevalancheProviderCapabilityDeclarationSource = {
  source: "provider-spi",
  readDeclaredCapabilities: (driverId) =>
    lookupCodevalancheProviderCapabilitySpi(driverId).spi?.declaredCapabilities ?? null,
}

const LEGACY_CATALOG_SOURCE: CodevalancheProviderCapabilityDeclarationSource = {
  source: "legacy-catalog",
  readDeclaredCapabilities: (driverId) =>
    getCodevalancheDesktopAiProviderDefinition(driverId)?.capabilities ?? null,
}

export const CODEVALANCHE_PROVIDER_CAPABILITY_SOURCES: readonly CodevalancheProviderCapabilityDeclarationSource[] = [
  PROVIDER_SPI_SOURCE,
  LEGACY_CATALOG_SOURCE,
]

/**
 * The one question the rest of Codevalanche asks. Unknown capability, unknown
 * provider, or a source that throws all resolve to `denied`.
 */
export function resolveCodevalancheProviderCapability(
  driverId: string,
  capabilityId: string,
): CodevalancheProviderCapabilityDecision {
  return decideCodevalancheProviderCapability({
    driverId,
    capabilityId,
    sources: CODEVALANCHE_PROVIDER_CAPABILITY_SOURCES,
  })
}

/*
 * There is deliberately NO boolean `codevalancheProviderSupports(driver, capability)`
 * convenience form.
 *
 * The whole defense of the `legacy-catalog` source — the reason it is not a
 * forbidden silent fallback — is that its provenance is stamped on the
 * decision and can be surfaced. A bare boolean throws that stamp away at the
 * call site, which is precisely where the owner decision ("every fallback must
 * be recorded AND accurately surfaceable") needs it to survive. A `true` that
 * cannot say whether it came from a migrated SPI or from an unmigrated catalog
 * row is a false receipt waiting to be written.
 *
 * Callers that only branch read `.status === "granted"` themselves; that costs
 * one property access and keeps the source in scope for the decision trail.
 * This was removed while the kernel still had ZERO consumers, on purpose —
 * after tranche 2 wires call sites the removal stops being free.
 */

/**
 * The parser DOOR's answer: the family-level parse result plus the door's own
 * resolution receipt. `resolvedDriverId` is the registered driver this door
 * understood the raw spelling to mean — the same resolution the capability
 * door stamps as `driverId` on its decisions — or null when the spelling is
 * not registered. It exists so door agreement is OBSERVABLE from outside: a
 * pin can prove both doors read every registered spelling as the same driver
 * without reaching into this registry's internals, and a mis-resolution
 * between two unmigrated families is a visible defect instead of two
 * identical-looking `absent`s.
 */
export type CodevalancheProviderReportedUsageDoorResult = CodevalancheProviderUsageParseResult & {
  readonly resolvedDriverId: CodevalancheProviderDriverId | null
}

/**
 * Parses a provider payload through the migrated family's parser.
 *
 * An UNREGISTERED spelling yields `absent`/`unknown-provider`; a registered
 * driver whose family has no migrated SPI yields `absent`/`unmigrated-provider`
 * — the kernel does not guess a wire shape on a provider's behalf, and it does
 * not call a driver it knows perfectly well "unknown". Every result carries
 * the door's `resolvedDriverId` receipt.
 */
export function parseCodevalancheProviderReportedUsage(
  driverId: string,
  input: CodevalancheProviderUsageParseInput,
): CodevalancheProviderReportedUsageDoorResult {
  const lookup = lookupCodevalancheProviderCapabilitySpi(driverId)
  if (lookup.outcome === "unknown-provider") {
    return { status: "absent", reason: "unknown-provider", resolvedDriverId: null }
  }
  if (lookup.outcome === "unmigrated-provider") {
    return { status: "absent", reason: "unmigrated-provider", resolvedDriverId: lookup.driverId }
  }
  return {
    ...runCodevalancheProviderUsageParser(lookup.spi.parseUsage, input),
    resolvedDriverId: lookup.driverId,
  }
}

/**
 * The cache-write billing DOOR: what a raw provider spelling declares about
 * cache-write pricing, or `unknown`.
 *
 * It reads through the same one lookup the capability and parser doors use, so
 * a registered alias resolves here exactly as it does there. Three routes reach
 * `unknown`, and they are all the same safety: a spelling the registry does not
 * know, a registered family that has not migrated, and a migrated family that
 * has not declared. Only an explicit declaration on a migrated SPI reads as
 * anything else — which is what stops "we forgot" from ever presenting as
 * "the vendor said so".
 */
