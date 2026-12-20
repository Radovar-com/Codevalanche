/**
 * The text-model provider population, as a RUNTIME value.
 *
 * This is the second of Codevalanche's two provider populations (the first is the
 * desktop catalog's `CODEVALANCHE_PROVIDER_DRIVER_IDS`). It used to exist only as a
 * hand-written type union, which is erased at runtime — so no census, no
 * conformance discovery and no coverage claim could see it. A suite that claims
 * to grade "every registered provider" while one whole register is invisible to
 * it is making a structurally false claim.
 *
 * The union below is DERIVED from this array, not the other way round, so the
 * array cannot drift from the type. `PROVIDERS` in `./providers/registry.ts` is
 * declared `Record<SupportedAiProvider, Provider>`, so it is total over this
 * array at compile time in both directions: an id added here without a provider
 * entry fails the typecheck (missing key), and a provider entry added there
 * without an id here fails it too (excess key). `lib/ai/**` is inside
 * `tsconfig.codevalanche-v2.json`'s include list, so that check is CI-enforced.
 */
export const SUPPORTED_AI_PROVIDER_IDS = [
  "gemini",
  "grok",
  "openai",
  "anthropic",
  "anthropic-cli",
  "zai",
  "zai-plan",
  "moonshot",
  "meta",
  "deepseek",
  "creator-local",
  "lmstudio",
  "openai-compatible-local",
  "openai-compatible-cloud",
] as const
