import type { CodevalancheStudioTechnicalApprovalCategory } from "../studio/codevalancheStudioTechnicalApprovals.ts"

export type CodevalancheStudioAgentLoopPermissionRequiredRequest = {
  id: string
  category: CodevalancheStudioTechnicalApprovalCategory
  actionLabel: string
  detail: string
  riskLabel?: string | null
}
