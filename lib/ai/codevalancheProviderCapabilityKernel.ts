/**
 * The provider capability kernel — one vocabulary, one parser contract.
 *
 * Why this module exists: the provider layer grew a separate capability
 * vocabulary per surface, and none of them has a query API. A capability that nothing can ask about
 * cannot fail closed, because it never answers at all.
 *
 * The two laws this kernel enforces:
 *
 *  1. An UNKNOWN capability is DENIED. Not "assumed available", not "warn and
 *     continue". A capability id outside `CODEVALANCHE_PROVIDER_CAPABILITY_IDS`, a
 *     driver id outside the provider registry, a declaration source that
 *     throws — every one of them resolves to `denied`, before any caller can
 *     act on it.
 *  2. Absent usage is UNKNOWN (null), never zero. A parser that reports no
 *     token field at all reports `absent`; it may not manufacture a 0 that
 *     would read downstream as "this turn cost nothing".
 *
 * Browser safety: this module imports only `providerIdentity.ts` and pulls in
 * no Node built-in, so a Studio Client Component may consult it. Keep it that
 * way — `tests/codevalanche-studio-client-graph-server-only-imports.test.mts` walks
 * the real import graph and any transport/pricing edge added here would fail
 * the /studio build, not just a unit test.
 */

import {
  isCodevalancheProviderDriverId,
  resolveCodevalancheProviderDriverAlias,
  type CodevalancheProviderDriverId,
} from "./providerIdentity.ts"
// Browser-safe by inspection AND by pin: `textModelCacheAccounting.ts` has no
// imports at all — no transport, no pricing, no Node built-in — which is why
// the rule-4 verdict may be shared with the kernel while `textModelUsage.ts`
// (which reads the pricing catalog through `node:fs`) may not. The import graph
// walker named in this module's header is what keeps that true.
import {
  judgeReportedTotalTokens,
  type ReportedTotalScope,
} from "./textModelCacheAccounting.ts"

/**
 * THE provider capability vocabulary. Closed set — a token outside this list
 * is not "a capability Codevalanche has not modelled yet", it is a denial.
 *
 * The spellings are the ones the desktop provider catalog already ships, so
 * the catalog's own union could be aliased onto this one without rewriting a
 * single declaration row.
 */
export const CODEVALANCHE_PROVIDER_CATALOG_CAPABILITY_IDS = [
  "chat",
  "streaming",
  "json_mode",
  "tool_use",
  "vision",
  "embeddings",
  "model_discovery",
  "reasoning_effort",
] as const

/**
 * Terms the kernel owns and the desktop catalog has NEVER shipped.
 *
 * They exist because the questions `lib/ai/providers/capabilities.ts` asks are
 * not answerable by the catalog vocabulary, and answering them with the nearest
 * catalog token would GRANT capabilities rather than describe them. Two measured
 * examples, both of which would have been fail-open:
 *
 *  - `json_mode` is declared by five families (gemini, zai, openai, lmstudio,
 *    openai-compatible-local) and means "accepts a free-form JSON response
 *    mode". `native_structured_output` means "the request carries a SCHEMA the
 *    decoder is constrained by" — `response_format: {type:"json_schema"}` on
 *    OpenAI, `responseJsonSchema` on Gemini. Only two of the five have it, and
 *    the agent loop picks its write contract from the answer.
 *  - `reasoning_effort` is a boolean "takes some reasoning control". The
 *    product needs the MECHANISM, because the request field differs per family
 *    and Gemini alone has two of them (`thinkingBudget` vs `thinkingLevel`,
 *    split by model generation in `resolveGeminiThinkingConfig`). A boolean
 *    cannot name a wire field.
 *
 * The split is load-bearing, not cosmetic. Every migrated family's SPI is
 * pinned equal to its catalog row on the CATALOG terms — that weld is what stops
 * a declaration drifting away from the row it shadows — and these terms are
 * excluded from that comparison because the row cannot express them. The
 * catalog is the source being migrated AWAY from; it must not grow new
 * vocabulary, and `tests/ai-provider-capability-kernel.test.mts` pins that
 * direction too.
 */
export const CODEVALANCHE_PROVIDER_KERNEL_ONLY_CAPABILITY_IDS = [
  /** The request carries a JSON SCHEMA the provider's decoder is bound by. */
  "native_structured_output",
  /**
   * ...and that decoder accepts the agent-loop write contract's LARGE union
   * schema. Gemini rejects it with HTTP 400 "too many states for serving" while
   * accepting the small diff schema, so this is a separate term and not a
   * refinement anybody can infer.
   */
  "native_structured_output_large_schema",
  /** The provider exposes a real token-count endpoint, not a local estimate. */
  "native_token_counting",
  /**
   * Codevalanche's transport for this family emits tool definitions and reads tool
   * calls back. Declared by NOBODY today, deliberately: `invokeToolCallingFallback`
   * in `providers/baseProvider.ts` returns `toolCalls: []` for every family, and
   * the Claude CLI text route passes `--tools ""`. The term exists so the day a
   * native tool path ships, it turns on in a DECLARATION instead of in a
   * hardcoded `false` nobody will remember to revisit.
   */
  "native_tool_calling",
  /**
   * A full-file write payload may ship as ONE JSON string instead of the
   * defensive `contentLines[]` array.
   *
   * Note the polarity, which is the whole reason for the spelling: ABSENT means
   * the line array, which is what every family except OpenAI receives today and
   * what an undeclared or unmigrated family must keep receiving. Naming the term
   * `line_based_file_payload` would have inverted that and quietly moved every
   * silent family onto the payload shape only a schema-constrained decoder can
   * escape correctly.
   */
  "single_string_file_payload",
  /** The OpenAI `reasoning_effort` request field. */
  "reasoning_effort_openai",
  /** Z.ai's `thinking`/`reasoning_effort` body, built by `zaiModelReasoningContract`. */
  "reasoning_effort_zai",
  /** Gemini `thinkingConfig.thinkingBudget`. */
  "reasoning_thinking_budget",
  /** Gemini `thinkingConfig.thinkingLevel` (the gemini-3 generation). */
  "reasoning_thinking_level",
] as const

export const CODEVALANCHE_PROVIDER_CAPABILITY_IDS = [
  ...CODEVALANCHE_PROVIDER_CATALOG_CAPABILITY_IDS,
  ...CODEVALANCHE_PROVIDER_KERNEL_ONLY_CAPABILITY_IDS,
] as const

export type CodevalancheProviderCapabilityId = (typeof CODEVALANCHE_PROVIDER_CAPABILITY_IDS)[number]

export type CodevalancheProviderCatalogCapabilityId =
  (typeof CODEVALANCHE_PROVIDER_CATALOG_CAPABILITY_IDS)[number]

const CODEVALANCHE_PROVIDER_CATALOG_CAPABILITY_ID_SET: ReadonlySet<string> = new Set(
  CODEVALANCHE_PROVIDER_CATALOG_CAPABILITY_IDS,
)

/**
 * Is this token one the desktop catalog is allowed to carry?
 *
 * The SPI-vs-catalog weld compares only these, and the catalog is separately
 * pinned to carry nothing else. Without the second direction the split would be
 * a loophole: a kernel-only token added to a catalog row would silently leave
 * the weld's comparison and stop being checked at all.
 */
export function isCodevalancheProviderCatalogCapabilityId(
  value: unknown,
): value is CodevalancheProviderCatalogCapabilityId {
  return typeof value === "string" && CODEVALANCHE_PROVIDER_CATALOG_CAPABILITY_ID_SET.has(value)
}

const CODEVALANCHE_PROVIDER_CAPABILITY_ID_SET: ReadonlySet<string> = new Set(
  CODEVALANCHE_PROVIDER_CAPABILITY_IDS,
)

export function isCodevalancheProviderCapabilityId(
  value: unknown,
): value is CodevalancheProviderCapabilityId {
  return typeof value === "string" && CODEVALANCHE_PROVIDER_CAPABILITY_ID_SET.has(value)
}

/**
 * THE kernel's driver-id door normalizer.
 *
 * Every kernel door — the capability decision AND the usage parser — reads its
 * raw, caller-supplied driver id through this function and through no other
 * path. It exists because the two doors previously disagreed: the capability
 * door resolved registered aliases while the parser door did a raw exact map
 * lookup, so `MOONSHOT` / `"moonshot "` were GRANTED chat and streaming while
 * the very same turn's token counts parsed to `absent`. A payload that a
 * provider really did report was silently dropped on the floor.
 *
 * That asymmetry is not fixable by making each door "remember" to normalize —
 * that is how it drifted apart in the first place. There is one function, both
 * doors call it, and `tests/ai-provider-capability-kernel.test.mts` runs the
 * same payload through both doors in every registered spelling and fails when
 * they disagree.
 *
 * Registered ALIASES resolve: `claude-cli` and `claude` are spellings the
 * identity registry itself owns, not unknown labels. A spelling the registry
 * does not know returns null, which every door reads as a denial.
 */
export function resolveCodevalancheProviderCapabilityDriverId(
  value: string,
): CodevalancheProviderDriverId | null {
  return resolveCodevalancheProviderDriverAlias(value)
}

type CodevalancheProviderCapabilityStatus = "granted" | "denied"

type CodevalancheProviderCapabilityReason =
  /** The provider's declaration source names this capability. */
  | "declared"
  /** The provider is known and did not declare it. */
  | "not-declared"
  /** The capability id is outside the closed vocabulary. */
  | "unknown-capability"
  /** The driver id is outside the provider registry. */
  | "unknown-provider"
  /** A declaration source threw. Denied, never "assume available". */
  | "resolver-error"

/**
 * Where the answer came from. Recorded on every decision so a migrated
 * provider is distinguishable from one still answered by the legacy catalog —
 * the kernel never silently substitutes one for the other.
 */
type CodevalancheProviderCapabilitySource = "provider-spi" | "legacy-catalog" | "none"

export type CodevalancheProviderCapabilityDecision = {
  /** Exactly what the caller asked, preserved for the decision trail. */
  readonly requestedDriverId: string
  readonly requestedCapabilityId: string
  /** Resolved forms, or null when the request did not name a known one. */
  readonly driverId: CodevalancheProviderDriverId | null
  readonly capabilityId: CodevalancheProviderCapabilityId | null
  readonly status: CodevalancheProviderCapabilityStatus
  readonly reason: CodevalancheProviderCapabilityReason
  readonly source: CodevalancheProviderCapabilitySource
}

/**
 * The SPI a provider family implements to join the kernel.
 *
 * `declaredCapabilities` is an allowlist: anything not on it is denied. There
 * is deliberately no "unknown"/"maybe" arm — a provider that cannot state a
 * capability does not have it as far as the kernel is concerned.
 */
export type CodevalancheProviderCapabilitySpi = {
  readonly driverId: CodevalancheProviderDriverId
  readonly declaredCapabilities: readonly CodevalancheProviderCapabilityId[]
  readonly parseUsage: CodevalancheProviderUsageParser
  /**
   * What this family's REPORTED total covers — a declared per-family fact, not
   * an implicit one, because the answer genuinely differs between families and
   * getting it wrong in either direction is a defect.
   *
   * Optional and defaulting to `"closed"`: a family that has not declared
   * itself open is judged by the stricter rule, so an undeclared family fails
   * toward surfacing a contradiction rather than toward silently accepting one.
   * Optional also keeps this additive — the eight closed families and any SPI a
   * sibling lane adds compile unchanged.
   *
   * See `judgeReportedTotalTokens` in `textModelCacheAccounting.ts` for the
   * vendor evidence behind the one family declared `"open"`.
   */
  readonly reportedTotalScope?: ReportedTotalScope
}

/**
 * The vendor statement that backs a declared cache-write billing semantic.
 *
 * A declaration without one is not a declaration, it is a guess wearing a type.
 * `quotedSentence` is copied verbatim from `sourceUrl`; both are pinned
 * non-empty by `tests/ai-provider-cache-write-billing.test.mts` so a future
 * family cannot land a semantic with an empty citation.
 */
/**
 * The one parser contract. Input is an already-decoded provider payload; the
 * contract owns no transport and no pricing, which is what keeps it usable
 * from both the runtime and a browser surface.
 */
export type { ReportedTotalScope }

export type CodevalancheProviderUsageParser = (
  input: CodevalancheProviderUsageParseInput,
) => CodevalancheProviderUsageParseResult

export type CodevalancheProviderUsageParseInput = {
  readonly modelId: string
  readonly payload: unknown
}

/**
 * Raw provider-reported counts. Every field is nullable and null means
 * UNKNOWN. Cost is deliberately absent: pricing is a separate concern and
 * belongs to the usage ledger, not to a capability parser.
 */
export type CodevalancheProviderReportedUsage = {
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly totalTokens: number | null
  readonly cacheReadInputTokens: number | null
  readonly cacheCreationInputTokens: number | null
  readonly reasoningOutputTokens: number | null
  readonly providerRequestId: string | null
  /**
   * Whether the family's own reported total survived rule 4 — carried
   * ALONGSIDE `totalTokens` because `null` alone cannot say which of two very
   * different things happened.
   *
   * `"unreported"` and `"refused"` both leave `totalTokens` null, and before
   * this field existed they were the same value to every downstream seam. That
   * ambiguity had a measured cost: `parseCodevalancheLocalReportedUsage` refused a
   * contradicting total, published null, and the next seam read that null as
   * "nothing reported", re-derived input + output, and republished the very sum
   * the refusal had rejected. A refusal that is indistinguishable from an
   * absence is not a refusal.
   *
   * A consumer that derives a total from the parts MUST check this field first:
   * `"refused"` means the total is unknown and deriving one destroys the signal
   * that the provider's arithmetic disagreed with itself.
   */
  readonly reportedTotalTokensStatus: ReportedTotalTokensStatus
}

/** The carried verdict. Mirrors `ReportedTotalTokensVerdict`'s arms. */
type ReportedTotalTokensStatus = "unreported" | "accepted" | "refused"

type CodevalancheProviderUsageAbsentReason =
  /** The family's parser ran and found no token field at all. */
  | "no-usage-reported"
  /** The family's parser threw. Absent, never a partially-built usage. */
  | "parser-error"
  /** The spelling is not registered with the identity registry at all. */
  | "unknown-provider"
  /**
   * The spelling RESOLVED to a registered driver, but that family has no
   * migrated SPI parser yet. Distinguished from `unknown-provider` on purpose:
   * before the split, a parser door that silently stopped resolving registered
   * aliases was byte-identical to "family not migrated yet", so the exact
   * alias-asymmetry defect this kernel exists to prevent was unobservable for
   * every unmigrated family. Both reasons stay fail-closed absent.
   */
  | "unmigrated-provider"

export type CodevalancheProviderUsageParseResult =
  | { readonly status: "reported"; readonly usage: CodevalancheProviderReportedUsage }
  | { readonly status: "absent"; readonly reason: CodevalancheProviderUsageAbsentReason }

/** A declaration source the kernel can consult, in authority order. */
export type CodevalancheProviderCapabilityDeclarationSource = {
  readonly source: Exclude<CodevalancheProviderCapabilitySource, "none">
  /**
   * Returns the capabilities this source declares for the driver, or null when
   * the source knows nothing about it. Throwing is treated as a denial.
   */
  readonly readDeclaredCapabilities: (
    driverId: CodevalancheProviderDriverId,
  ) => readonly string[] | null
}

/**
 * The kernel decision. Pure: the caller supplies the declaration sources in
 * authority order, so this function is testable without a registry and cannot
 * pick up a stale module-level cache.
 */
export function decideCodevalancheProviderCapability(input: {
  readonly driverId: string
  readonly capabilityId: string
  readonly sources: readonly CodevalancheProviderCapabilityDeclarationSource[]
}): CodevalancheProviderCapabilityDecision {
  const requested = {
    requestedDriverId: input.driverId,
    requestedCapabilityId: input.capabilityId,
  }

  // Fail-closed gate 1: the capability vocabulary is closed. Checked BEFORE
  // any source is consulted so a source cannot grant a token the kernel does
  // not know how to reason about.
  if (!isCodevalancheProviderCapabilityId(input.capabilityId)) {
    return {
      ...requested,
      driverId: isCodevalancheProviderDriverId(input.driverId) ? input.driverId : null,
      capabilityId: null,
      status: "denied",
      reason: "unknown-capability",
      source: "none",
    }
  }
  const capabilityId = input.capabilityId

  // Fail-closed gate 2: the provider registry is closed. Read through the ONE
  // door normalizer both kernel doors share, so this door and the parser door
  // can never disagree about what a spelling means. A spelling the registry
  // does not know denies; denying a registered alias would not be safety, it
  // would just push callers around the kernel.
  const driverId = resolveCodevalancheProviderCapabilityDriverId(input.driverId)
  if (driverId === null) {
    return {
      ...requested,
      driverId: null,
      capabilityId,
      status: "denied",
      reason: "unknown-provider",
      source: "none",
    }
  }

  for (const source of input.sources) {
    let declared: readonly string[] | null
    try {
      declared = source.readDeclaredCapabilities(driverId)
    } catch {
      // Fail-closed gate 3: a source that throws denies. It never falls
      // through to a more permissive source and never defaults to available.
      return {
        ...requested,
        driverId,
        capabilityId,
        status: "denied",
        reason: "resolver-error",
        source: source.source,
      }
    }
    if (declared === null) continue
    if (declared.includes(capabilityId)) {
      return {
        ...requested,
        driverId,
        capabilityId,
        status: "granted",
        reason: "declared",
        source: source.source,
      }
    }
    // First source that knows this driver is authoritative for it. Falling
    // through to a lower-authority source would be a silent upgrade.
    return {
      ...requested,
      driverId,
      capabilityId,
      status: "denied",
      reason: "not-declared",
      source: source.source,
    }
  }

  // No source knows this driver. A registered driver reaching here means its
  // declaration went missing, which is denial, not availability.
  return {
    ...requested,
    driverId,
    capabilityId,
    status: "denied",
    reason: "unknown-provider",
    source: "none",
  }
}

/**
 * Runs a provider's usage parser under the kernel's fail-closed reading.
 *
 * Two normalizations the contract cannot leave to each implementation:
 *  - a parser that throws yields `absent`, never a partially-built usage;
 *  - a `reported` result with no token field at all is downgraded to `absent`,
 *    so "the provider said nothing" can never be read as "the provider said
 *    zero".
 */
export function runCodevalancheProviderUsageParser(
  parser: CodevalancheProviderUsageParser | null | undefined,
  input: CodevalancheProviderUsageParseInput,
): CodevalancheProviderUsageParseResult {
  if (!parser) {
    return { status: "absent", reason: "unknown-provider" }
  }
  let result: CodevalancheProviderUsageParseResult
  try {
    result = parser(input)
  } catch {
    return { status: "absent", reason: "parser-error" }
  }
  if (result.status === "absent") return result
  const usage = result.usage
  const reportedAnyToken =
    usage.inputTokens !== null ||
    usage.outputTokens !== null ||
    usage.totalTokens !== null
  if (!reportedAnyToken) {
    return { status: "absent", reason: "no-usage-reported" }
  }
  return result
}

/**
 * The token normalizer the parser contract is defined in terms of.
 *
 * Deliberately duplicated behavior from `normalizeTokenCount` in
 * `textModelUsage.ts`: that module reads the pricing catalog through
 * `node:fs`, and importing it here would drag the whole pricing surface into
 * any browser bundle that consults the kernel. The two are pinned equivalent
 * by `tests/ai-provider-capability-kernel.test.mts`; the later tranche that
 * migrates the remaining families collapses them into one.
 */
export function normalizeCodevalancheProviderTokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null
}

/**
 * Convenience builder so an SPI never forgets a nullable field — and the ONE
 * place rule 4 is applied on the parser side.
 *
 * Every one of the nine migrated SPIs builds its result through here, so
 * judging the reported total in this function is what makes the policy uniform
 * by construction: a family cannot opt out of the verdict, and a family that
 * hand-rolled its own reading (as `creator-local` did) no longer can. All a
 * family declares is its `reportedTotalScope`; the arithmetic is shared.
 */
export function buildCodevalancheProviderReportedUsage(input: {
  readonly inputTokens?: number | null
  readonly outputTokens?: number | null
  readonly totalTokens?: number | null
  readonly cacheReadInputTokens?: number | null
  readonly cacheCreationInputTokens?: number | null
  readonly reasoningOutputTokens?: number | null
  readonly providerRequestId?: string | null
  /** The family's declared scope; defaults to the stricter `"closed"`. */
  readonly reportedTotalScope?: ReportedTotalScope
  /**
   * Opt-in to DERIVING the total from the parts when the family reported none
   * — `creator-local`'s documented rule 3, kept a declared per-family behavior
   * rather than a silent default, because seven of the nine families do NOT
   * derive here and turning it on for all of them would invent totals their
   * fixtures correctly assert are unknown.
   *
   * Deriving only ever fills an ABSENCE. It cannot resurrect a REFUSED total:
   * that is the exact quiet correction rule 4 exists to prevent, and the
   * verdict is consulted before this flag is.
   */
  readonly deriveTotalWhenUnreported?: boolean
}): CodevalancheProviderReportedUsage {
  const inputTokens = input.inputTokens ?? null
  const outputTokens = input.outputTokens ?? null
  const verdict = judgeReportedTotalTokens({
    inputTokens,
    outputTokens,
    reportedTotalTokens: input.totalTokens,
    scope: input.reportedTotalScope,
  })
  // Note the arm: only `unreported` derives. A `refused` total stays UNKNOWN.
  const derivedTotalTokens = verdict.status === "unreported"
    && input.deriveTotalWhenUnreported
    && inputTokens !== null
    && outputTokens !== null
    ? inputTokens + outputTokens
    : null
  return {
    inputTokens,
    outputTokens,
    // A refused total is published as UNKNOWN, exactly as an unreported one is
    // — the difference is carried by the status beside it, not by this number.
    totalTokens: verdict.totalTokens ?? derivedTotalTokens,
    cacheReadInputTokens: input.cacheReadInputTokens ?? null,
    cacheCreationInputTokens: input.cacheCreationInputTokens ?? null,
    reasoningOutputTokens: input.reasoningOutputTokens ?? null,
    providerRequestId: input.providerRequestId ?? null,
    reportedTotalTokensStatus: verdict.status,
  }
}
