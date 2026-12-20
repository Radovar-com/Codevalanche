import type { CodevalancheRecoveryReport } from "../../../../lib/codevalanche/workspace/recoveryReport.ts"

export type CodevalancheDesktopAgentRevertUiState = {
  status: "idle" | "reverting" | "reverted" | "failed"
  error: string | null
  changedPaths: string[]
  recoveryReport?: CodevalancheRecoveryReport | null
}
