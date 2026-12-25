import type { AgentScreenData } from "./codevalancheAgentScreen.ts"

export type RecoveryStateAnswer = AgentScreenData<"runs.recoveryState">

/** Keep the previous timeline state when the read fails or choices are malformed.
 * An absent list still denotes the legacy recovery UI. */
export function readRecoveryStateAnswer(result: RecoveryStateAnswer): RecoveryStateAnswer | null {
  if (!result.ok) return null
  if (result.choices !== undefined && !Array.isArray(result.choices)) return null
  return result
}
