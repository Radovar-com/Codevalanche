/** Shared display/write bounds; this module is safe in the settings client. */
export const CODEVALANCHE_LOCAL_AI_MIN_CONTEXT_TOKENS = 2048
export const CODEVALANCHE_LOCAL_AI_MAX_CONTEXT_TOKENS = 1_048_576
export const CODEVALANCHE_LOCAL_AI_MAX_IDLE_UNLOAD_SECONDS = 7 * 24 * 60 * 60
/** The "All models" defaults Reset to defaults returns to; the server defaults read the same two. */
export const CODEVALANCHE_LOCAL_AI_DEFAULT_IDLE_UNLOAD_SECONDS = 3600
export const CODEVALANCHE_LOCAL_AI_DEFAULT_LOAD_GUARDRAILS = "relaxed" as const
