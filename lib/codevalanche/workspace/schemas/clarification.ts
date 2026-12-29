import type { z } from "zod"
import type { ProjectIntakeReferenceSchema } from "../../intake/ProjectIntake.ts"
import type { CodevalancheWorkspaceAgentRequestMode } from "./agent-loop-intent.ts"

export type CodevalancheWorkspaceImplementationBrief = {
  goal: string
  confirmedScope: string[]
  outOfScope: string[]
  designSource: "workspace" | "figma" | "mixed"
  fidelity: "exact" | "close" | "inspired"
  language: "natural" | "bilingual" | "multilingual"
  executionMode: "direct" | "phased" | "explore-options"
  sourceIntake?: z.infer<typeof ProjectIntakeReferenceSchema>
  assumptions: string[]
  userDecisions: Record<string, string>
  createdAt: string
  runId: string
}

export type CodevalancheWorkspaceAgentLoopClarification = {
  status: "needs_clarification" | "answered" | "skipped"
  request: {
    pausedRunId: string
    workspaceId: string
    prompt: string
    modelId: string
    mode: CodevalancheWorkspaceAgentRequestMode
    questions: {
      id: string
      category: "scope" | "design-source" | "language" | "fidelity" | "risk" | "execution"
      question: string
      rationale: string
      required: boolean
      blocksExecution: boolean
      options: {
        id: string
        label: string
        description?: string
        recommended?: boolean
        risk?: "low" | "medium" | "high"
        impliesIntent?: Record<string, unknown>
      }[]
      allowOther: boolean
      allowDecideForMe: boolean
    }[]
    ambiguityReport: {
      needsClarification: boolean
      complexityScore: number
      ambiguityScore: number
      affectedSurfaceCount: number
      missingCriticalDecisions: string[]
      externalDesignSourceAttached: boolean
      reasons: string[]
    }
    implementationBrief: CodevalancheWorkspaceImplementationBrief
    createdAt: string
  }
}
