import { workspaceRouteTargets, workspaceContractTargets } from "../../generated/contracts/workspace-routes/workspace-tree-limits.ts"
import { flattenCodevalancheWorkspaceTree, getCodevalancheWorkspaceProjectFileKind } from "./workspaceProjectIntelligence.ts"
import { getCodevalancheWorkspace, getCodevalancheWorkspaceTree, readCodevalancheWorkspaceFile } from "./workspaceStore.ts"
import type { CodevalancheWorkspaceTemplateId } from "./workspaceTypes.ts"
import type { CodevalancheWorkspaceTreeEntry } from "./workspaceTypes.ts"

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

const INTAKE_DOCUMENT_PATH = "docs/codevalanche-intake.md"

export async function buildWorkspaceIntakeReport(workspaceId: string, knownTree?: CodevalancheWorkspaceTreeEntry[]): Promise<CodevalancheWorkspaceIntakeReport> {
  const workspace = await getCodevalancheWorkspace(workspaceId)
  const [tree, intakeDocument] = await Promise.all([
    knownTree ?? getCodevalancheWorkspaceTree(workspace.id),
    readCodevalancheWorkspaceFile(workspace.id, INTAKE_DOCUMENT_PATH).catch(() => ""),
  ])
  const files = flattenCodevalancheWorkspaceTree(tree)
  const routeFiles = files.filter((file) => getCodevalancheWorkspaceProjectFileKind(file.path) === "route").map((file) => file.path)
  const contractFiles = files.filter((file) => getCodevalancheWorkspaceProjectFileKind(file.path) === "contract").map((file) => file.path)
  const componentCount = files.filter((file) => getCodevalancheWorkspaceProjectFileKind(file.path) === "component").length
  const manifestBrief = workspace.brief?.trim() || ""
  const documentBrief = extractBrief(intakeDocument)

  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    templateId: workspace.templateId,
    sourceOfTruth: "tier2_code",
    intakeRole: "creation_brief",
    brief: {
      value: manifestBrief || documentBrief || "No user brief recorded. Use the next prompt as the project goal.",
      suppliedByUser: Boolean(manifestBrief),
      storedInManifest: workspace.brief !== null,
      documentPath: INTAKE_DOCUMENT_PATH,
    },
    generationPlan: {
      objective: `Build ${workspace.name} according to the user's request and the current project source.`,
      templateDirection: "General-purpose codebase; choose the stack and structure from the task and existing files.",
      primaryRouteTargets: routeFiles.slice(0, workspaceRouteTargets),
      expectedContractTargets: contractFiles.slice(0, workspaceContractTargets),
      acceptanceCriteria: [
        "Source changes are inspectable and reviewable.",
        "Local imports resolve and safety checks pass.",
        "Stack-native checks run, or skipped verification is explicit.",
        "The export bundle contains source and review evidence.",
      ],
      recommendedNextPrompts: [
        "Implement the requested behavior using the current project conventions.",
        "Run the project's checks and repair any real failures.",
        "Review the changed files and summarize remaining risks.",
      ],
    },
    currentProjectShape: {
      fileCount: files.length,
      routeCount: routeFiles.length,
      componentCount,
      contractCount: contractFiles.length,
      routeFiles,
      contractFiles,
    },
    guardrails: [
      "Current source code is the implementation authority.",
      "Do not infer a framework or file layout that the task and project do not require.",
      "Do not hide failed or skipped verification behind success language.",
    ],
    generatedAt: new Date().toISOString(),
  }
}

function extractBrief(markdown: string) {
  return /## Project Brief\s+([\s\S]*?)(?=\n## |$)/i.exec(markdown)?.[1]?.trim() || ""
}
