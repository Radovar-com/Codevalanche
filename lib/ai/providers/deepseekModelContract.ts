/**
 * Browser-safe DeepSeek model identity.
 *
 * Static vendor facts only. This module deliberately imports NOTHING: it is
 * reached from Studio Client Components through the model picker and Settings,
 * and any edge from here into transport, pricing, or credentials would drag
 * `node:dns` / `node:fs` into the browser bundle and break the /studio build.
 * The runtime imports these same constants, so there is exactly one definition
 * of each model's identity and the picker can never drift from the route.
 *
 * Mirrors `moonshotModelContract.ts`, which is the shape this family follows.
 *
 * ---------------------------------------------------------------------------
 * EVIDENCE STATUS — read before trusting a number below.
 *
 * These values are transcribed from DeepSeek's published API documentation
 * (https://api-docs.deepseek.com). The CATALOG was refreshed on 2026-09-11
 * from https://api-docs.deepseek.com/quick_start/pricing, which by then listed
 * exactly two models — `deepseek-flash` and `deepseek-v4-pro`, both 1M context,
 * both "MAXIMUM: 384K" output, both "Supports both non-thinking and thinking
 * (default) modes" — and no longer listed the `deepseek-chat` /
 * `deepseek-reasoner` pair this table used to serve. The Anthropic-compatible
 * guide (https://api-docs.deepseek.com/guides/anthropic_api, same date) names
 * the same two ids and states that an unsupported model name is mapped by the
 * backend to `deepseek-flash`.
 *
 * The two numbers are the documentation's own round figures read as decimal
 * (384K as 384 000, not 393 216). Erring low is the safe direction here: see
 * the paragraph below on what a wrong ceiling costs.
 *
 * They were NOT re-verified against a live
 * call or a captured payload in this lane: no DeepSeek credential was
 * available and this repo carries no DeepSeek wire fixture (contrast
 * `tests/fixtures/moonshot-kimi-k25-chat-completions.mts`, which is a frozen
 * capture). They are therefore `attested`, not `verified`.
 *
 * What that costs, and why it is survivable: nothing in the runtime FAILS OPEN
 * on a wrong number here. `DEEPSEEK_*_MAX_OUTPUT_TOKENS` is only ever used to
 * REFUSE an over-large request before a socket opens, so a ceiling set too low
 * produces a typed local refusal rather than a surprise bill, and a context
 * window is display metadata. The wire-shape assumptions that could actually
 * corrupt a turn live in `deepseekCapabilitySpi.ts`, and each one is written to
 * accept both the DeepSeek spelling and the OpenAI-compatible spelling so a
 * dialect drift degrades to "unknown", never to zero. See the header there.
 */

/** Codevalanche's qualified selection ids. Always `deepseek:`-prefixed. */
export const DEEPSEEK_FLASH_MODEL_ID = "deepseek:deepseek-flash"
export const DEEPSEEK_V4_PRO_MODEL_ID = "deepseek:deepseek-v4-pro"

/** The ids sent as `model` on the wire. */
export const DEEPSEEK_FLASH_API_MODEL_ID = "deepseek-flash"
export const DEEPSEEK_V4_PRO_API_MODEL_ID = "deepseek-v4-pro"

/** Picker labels. */
const DEEPSEEK_FLASH_DISPLAY_NAME = "DeepSeek Flash"
const DEEPSEEK_V4_PRO_DISPLAY_NAME = "DeepSeek V4 Pro"

/**
 * The ids this catalog used to serve, and what they resolve to now.
 *
 * `deepseek-chat` and `deepseek-reasoner` were this family's whole catalog
 * until the vendor's pricing page stopped listing them
 * (https://api-docs.deepseek.com/quick_start/pricing, read 2026-09-11, which
 * publishes `deepseek-flash` and `deepseek-v4-pro` and nothing else). They
 * survive HERE and only here, because a conversation saved last month names
 * one of them and must still open: a stored selection that resolves to null
 * is a conversation whose model row silently disappears.
 *
 * BOTH map to Flash, not one each. The legacy pair was one model in two modes
 * — `deepseek-chat` its non-thinking mode, `deepseek-reasoner` its thinking
 * mode — and neither was ever the premium route, so promoting `reasoner` to
 * `v4-pro` would silently move a saved conversation onto a more expensive
 * model. `lib/ai/codevalancheApiKeyHarnessGateways.ts` maps the same pair the
 * same way for the harness launch, for the same reason.
 *
 * An alias is a READ path. It is not offered in the picker, and it is not a
 * second name for a live model: `DEEPSEEK_MODELS` is the catalog.
 */
const DEEPSEEK_LEGACY_MODEL_ID_ALIASES: Readonly<Record<string, string>> = {
  "deepseek:deepseek-chat": DEEPSEEK_FLASH_MODEL_ID,
  "deepseek:deepseek-reasoner": DEEPSEEK_FLASH_MODEL_ID,
}

/** The retired selection ids, for allow-lists that must keep admitting them. */
export const DEEPSEEK_LEGACY_MODEL_IDS = Object.freeze(
  Object.keys(DEEPSEEK_LEGACY_MODEL_ID_ALIASES),
) as readonly string[]

/**
 * The two routes this family serves, as one table.
 *
 * `emitsReasoningContent` is the field that matters most in this file. It is
 * what tells the runtime that an ANSWERLESS turn is an
 * expected shape (the model spent its budget in `reasoning_content`) rather
 * than an invalid response — the distinction that keeps a paid generation from
 * rendering as a blank answer. It is a per-model DECLARATION rather than a
 * runtime sniff so that a model added later must state its own answer, instead
 * of inheriting a reasoning story nobody checked.
 */
export type DeepSeekModelDefinition = {
  /** Codevalanche's qualified selection id. */
  readonly modelId: string
  /** The id that travels as `model` on the wire. */
  readonly apiModelId: string
  readonly displayName: string
  /** Vendor-documented context window, in tokens. */
  readonly contextWindowTokens: number
  /**
   * Vendor-documented `max_tokens` ceiling. In thinking mode this budget
   * is shared with the reasoning the model does not show, which is exactly how
   * a turn can consume tokens and still carry no answer.
   */
  readonly maxOutputTokens: number
  /** Whether this route can answer in `reasoning_content` instead of `content`. */
  readonly emitsReasoningContent: boolean
}

export const DEEPSEEK_MODELS: readonly DeepSeekModelDefinition[] = [
  {
    modelId: DEEPSEEK_FLASH_MODEL_ID,
    apiModelId: DEEPSEEK_FLASH_API_MODEL_ID,
    displayName: DEEPSEEK_FLASH_DISPLAY_NAME,
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 384_000,
    emitsReasoningContent: true,
  },
  {
    modelId: DEEPSEEK_V4_PRO_MODEL_ID,
    apiModelId: DEEPSEEK_V4_PRO_API_MODEL_ID,
    displayName: DEEPSEEK_V4_PRO_DISPLAY_NAME,
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 384_000,
    emitsReasoningContent: true,
  },
]

/**
 * Resolves a Codevalanche selection id to its route, or null when this family does
 * not serve it.
 *
 * Null rather than a throw, and EXACT-MATCH rather than prefix-match: the
 * caller decides what an unknown id means, and an id this table does not list
 * is never silently served by the nearest entry. Unprefixed vendor grammars
 * are how DeepSeek and Grok ids historically reached the wrong provider — see
 * the comment in `textModelProviderIds.ts` that names this exact failure mode.
 */
export function resolveDeepSeekModel(modelId: string): DeepSeekModelDefinition | null {
  const normalized = modelId.trim().toLowerCase()
  // A retired id is rewritten to the route it became, then matched exactly like
  // any other. The alias table is a closed list of ids this catalog ONCE
  // served, so an id it never served still resolves to null.
  const resolved = DEEPSEEK_LEGACY_MODEL_ID_ALIASES[normalized] ?? normalized
  return DEEPSEEK_MODELS.find((model) => model.modelId === resolved) ?? null
}
