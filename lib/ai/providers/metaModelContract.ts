/**
 * Browser-safe Meta Muse Spark model identity.
 *
 * Same rule as `moonshotModelContract.ts` beside it: this module imports
 * NOTHING. It is reached from Studio Client Components through the model
 * picker and Settings, and any edge from here into transport, pricing, or
 * credentials would drag `node:dns` / `node:fs` into the browser bundle and
 * break the /studio build.
 *
 * VENDOR EVIDENCE, read on 2026-09-05:
 *  - https://dev.meta.ai/docs — "Base URL: https://api.meta.ai/v1",
 *    Bearer authentication, and the model table listing `muse-spark-1.3`,
 *    `muse-spark-1.2`, `muse-spark-1.1` (each 1,048,576-token context),
 *    the two `-contributor` variants, `muse-image-1.0` and
 *    `muse-voice-transcribe-1.0`.
 *  - https://dev.meta.ai/docs/protocols/chat-completions — the
 *    OpenAI-compatible Chat Completions protocol, SSE streaming via
 *    `stream: true`, the five message roles, and the constraint that
 *    "Muse Spark always reasons" with `stop`, `n > 1` and `logprobs`
 *    unsupported on reasoning models.
 *  - https://dev.meta.ai/docs/pricing-rate-limits.md — standard tier
 *    $1.25/1M input, $0.15/1M cached input, $4.25/1M output; 3,000 RPM and
 *    4,000,000 TPM per team.
 *
 * The `-contributor` variants are DELIBERATELY not shipped here. They buy a
 * ~92% discount by granting Meta permission to train on the prompts and
 * outputs that pass through them. That is a data-sharing decision belonging to
 * the owner, not a model the picker may offer by default; see
 * RECEIPT-meta-provider.md.
 */

/** Codevalanche's qualified selection id. */
export const META_MUSE_SPARK_MODEL_ID = "meta:muse-spark-1.3"

/** The id sent as `model` on the wire. */
export const META_MUSE_SPARK_API_MODEL_ID = "muse-spark-1.3"

/** Vendor-documented 1M context window (dev.meta.ai/docs model table). */
export const META_MUSE_SPARK_CONTEXT_WINDOW_TOKENS = 1_048_576

/**
 * The ceiling Codevalanche will accept for `max_completion_tokens`.
 *
 * The vendor's model table publishes the context window and leaves "Max
 * output" unspecified, so this is NOT a vendor-published output ceiling: it is
 * the context window used as the only defensible upper bound, exactly as the
 * Moonshot contract does. A request above it is refused locally rather than
 * dispatched to be refused remotely.
 */
export const META_MUSE_SPARK_MAX_COMPLETION_TOKENS_CEILING = 1_048_576

/** Picker label for the single attested Meta route. */
export const META_MUSE_SPARK_DISPLAY_NAME = "Muse Spark 1.3"
