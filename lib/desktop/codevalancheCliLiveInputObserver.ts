/** Read existing native input registrations without creating or changing them. */
const CODEVALANCHE_CLAUDE_LIVE_INPUTS_KEY = "__codevalancheClaudeCliLiveInputsV1" as const
export const CODEVALANCHE_CODEX_LIVE_INPUTS_KEY = "__codevalancheCodexCliLiveInputsV1" as const

type LiveInputObservationGlobal = typeof globalThis & {
  [CODEVALANCHE_CLAUDE_LIVE_INPUTS_KEY]?: ReadonlyMap<string, unknown>
  [CODEVALANCHE_CODEX_LIVE_INPUTS_KEY]?: ReadonlyMap<string, unknown>
}

export function hasClaudeCliLiveInput(runId: string): boolean {
  return (globalThis as LiveInputObservationGlobal)[CODEVALANCHE_CLAUDE_LIVE_INPUTS_KEY]?.has(runId) ?? false
}

export function hasCodexCliLiveInput(runId: string): boolean {
  return (globalThis as LiveInputObservationGlobal)[CODEVALANCHE_CODEX_LIVE_INPUTS_KEY]?.has(runId) ?? false
}
