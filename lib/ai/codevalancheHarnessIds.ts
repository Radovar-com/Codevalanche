/**
 * `CODEVALANCHE_HARNESS_IDS`: the closed list of agent harnesses, in registry
 * order. This is the ONE place the list is written. `codevalancheHarnessRegistry.ts`
 * describes each harness; `scripts/contracts/generate-harness-registry.mts`
 * writes both into the Rust registry (`codevalanche-harness-registry/src/registry.json`),
 * which every Rust crate reads. Schemas import the list from here instead of
 * restating it. Adding a harness: one id here, one descriptor in the registry.
 */
export const CODEVALANCHE_HARNESS_IDS = [
  "claude-code",
  "codex",
  "deepseek-harness",
  "gemini-cli",
  "zcode",
  "grok",
  "acp",
  "opencode",
  "pi",
  "muse",
] as const

export type CodevalancheHarnessId = (typeof CODEVALANCHE_HARNESS_IDS)[number]
