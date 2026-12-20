/**
 * Browser-safe Moonshot model identity.
 *
 * These are static vendor facts, nothing else. This module deliberately
 * imports NOTHING: it is reached from Studio Client Components through the
 * model picker and Settings, and any edge from here into transport, pricing,
 * or credentials would drag `node:dns` / `node:fs` into the browser bundle and
 * break the /studio build.
 *
 * The runtime imports these same constants, so there is exactly one definition
 * of the model's identity and the picker can never drift from the route.
 *
 * Source: platform.kimi.ai (platform.moonshot.ai 301-redirects there).
 */

/** Codevalanche's qualified selection id. */
export const MOONSHOT_KIMI_K3_MODEL_ID = "moonshot:kimi-k3"

/** The id sent as `model` on the wire. */
export const MOONSHOT_KIMI_K3_API_MODEL_ID = "kimi-k3"

/** Vendor-documented 1M context window. */
export const MOONSHOT_KIMI_K3_CONTEXT_WINDOW_TOKENS = 1_048_576

/** Vendor-documented `max_completion_tokens` ceiling (server default 131072). */
export const MOONSHOT_KIMI_K3_MAX_COMPLETION_TOKENS_CEILING = 1_048_576

/** Picker label for the single attested Moonshot route. */
export const MOONSHOT_KIMI_K3_DISPLAY_NAME = "Kimi K3"
