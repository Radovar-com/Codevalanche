import type { CodevalancheWorkspaceTemplateId } from "./workspaceTypes.ts"

export type CodevalancheWorkspaceIntakeReport = {
  workspaceId: string
  workspaceName: string
  templateId: CodevalancheWorkspaceTemplateId
  sourceOfTruth: "tier2_code"
  intakeRole: "creation_brief"
  brief: { value: string; suppliedByUser: boolean; storedInManifest: boolean; documentPath: string }
  generationPlan: {
    objective: string
    templateDirection: string
    primaryRouteTargets: string[]
    expectedContractTargets: string[]
    acceptanceCriteria: string[]
    recommendedNextPrompts: string[]
  }
  currentProjectShape: {
    fileCount: number
    routeCount: number
    componentCount: number
    contractCount: number
    routeFiles: string[]
    contractFiles: string[]
  }
  guardrails: string[]
  generatedAt: string
}
