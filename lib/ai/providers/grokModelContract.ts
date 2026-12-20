/**
 * Browser-safe Grok / xAI model identity.
 *
 * Static vendor facts only. This module deliberately imports NOTHING, for the
 * same reason as the Moonshot contract beside it: it is reached from Studio
 * Client Components, and an edge into transport or pricing would pull
 * `node:dns` / `node:fs` into the browser bundle and break the /studio build.
 *
 * The Responses runtime imports these same constants, so the picker and the
 * route can never name different models.
 *
 * Source: docs.x.ai model detail page for grok-4.5.
 */

/** Codevalanche's qualified selection id. */
export const GROK_4_5_MODEL_ID = "grok:grok-4.5"

/** The id sent as `model` on the wire. */
export const GROK_4_5_API_MODEL_ID = "grok-4.5"

/** Vendor-documented context window. */
export const GROK_4_5_CONTEXT_WINDOW_TOKENS = 500_000

/** Picker label for the single attested xAI route. */
export const GROK_4_5_DISPLAY_NAME = "Grok 4.5"
