import { z } from "zod"

import { ProjectIntakeReferenceSchema } from "../../intake/ProjectIntake.ts"
import { CodevalancheWorkspaceAgentRequestModeSchema } from "./agent-loop-intent.ts"

const CodevalancheWorkspaceClarificationCategorySchema = z.enum([
  "scope",
  "design-source",
  "language",
  "fidelity",
  "risk",
  "execution",
])

const CodevalancheWorkspaceClarificationQuestionOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1).optional(),
  recommended: z.boolean().optional(),
  risk: z.enum(["low", "medium", "high"]).optional(),
  impliesIntent: z.record(z.string(), z.unknown().optional()).optional(),
})

const CodevalancheWorkspaceClarificationQuestionSchema = z.object({
  id: z.string().min(1),
  category: CodevalancheWorkspaceClarificationCategorySchema,
  question: z.string().min(1),
  rationale: z.string().min(1),
  required: z.boolean(),
  blocksExecution: z.boolean(),
  options: z.array(CodevalancheWorkspaceClarificationQuestionOptionSchema).min(1).max(5),
  allowOther: z.boolean(),
  allowDecideForMe: z.boolean(),
})

const CodevalancheWorkspaceAmbiguityReportSchema = z.object({
  needsClarification: z.boolean(),
  complexityScore: z.number().min(0).max(100),
  ambiguityScore: z.number().min(0).max(100),
  affectedSurfaceCount: z.number().int().nonnegative(),
  missingCriticalDecisions: z.array(z.string().min(1)),
  externalDesignSourceAttached: z.boolean(),
  reasons: z.array(z.string().min(1)),
})

export const CodevalancheWorkspaceImplementationBriefSchema = z.object({
  goal: z.string().min(1),
  confirmedScope: z.array(z.string().min(1)),
  outOfScope: z.array(z.string().min(1)),
  designSource: z.enum(["workspace", "figma", "mixed"]),
  fidelity: z.enum(["exact", "close", "inspired"]),
  language: z.enum(["natural", "bilingual", "multilingual"]),
  executionMode: z.enum(["direct", "phased", "explore-options"]),
  sourceIntake: ProjectIntakeReferenceSchema.optional(),
  assumptions: z.array(z.string().min(1)),
  userDecisions: z.record(z.string(), z.string().min(1)),
  createdAt: z.string().datetime(),
  runId: z.string().min(1),
})

export const CodevalancheWorkspaceClarificationRequestSchema = z.object({
  pausedRunId: z.string().min(1),
  workspaceId: z.string().min(1),
  prompt: z.string().min(1),
  modelId: z.string().min(1),
  mode: CodevalancheWorkspaceAgentRequestModeSchema,
  questions: z.array(CodevalancheWorkspaceClarificationQuestionSchema).min(1).max(4),
  ambiguityReport: CodevalancheWorkspaceAmbiguityReportSchema,
  implementationBrief: CodevalancheWorkspaceImplementationBriefSchema,
  createdAt: z.string().datetime(),
})

export const CodevalancheWorkspaceAgentLoopClarificationSchema = z.object({
  status: z.enum(["needs_clarification", "answered", "skipped"]),
  request: CodevalancheWorkspaceClarificationRequestSchema,
})

export type CodevalancheWorkspaceImplementationBrief = z.infer<
  typeof CodevalancheWorkspaceImplementationBriefSchema
>
