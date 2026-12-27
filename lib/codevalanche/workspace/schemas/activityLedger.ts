import { z } from "zod"
import { PROJECT_LEDGER_COORDINATION_CODES } from "../../../generated/contracts/wire-constants/wire-constants.ts"
import { CodevalancheWorkspaceAgentCoordinationFileDiffSchema } from "./history.ts"
import { CodevalancheWorkspaceAgentToolNameSchema } from "./shared.ts"
import { CodevalancheProjectsActionPresentationSchema } from "../../../projects/codevalancheProjectsActionPresentation.ts"

const CodevalancheWorkspaceActivityLedgerStatusSchema = z.enum([
  "neutral",
  "pass",
  "warn",
  "blocked",
])



export type CodevalancheWorkspaceActivityLedgerStatus = z.infer<
  typeof CodevalancheWorkspaceActivityLedgerStatusSchema
>



const CodevalancheWorkspaceActivityLedgerEntryDetailSchema = z.object({
  label: z.string().min(1),
  value: z.string().min(1),
  status: CodevalancheWorkspaceActivityLedgerStatusSchema.nullable(),
})

const LedgerLineSchema = z.object({
  projectsAction: CodevalancheProjectsActionPresentationSchema.optional().catch(undefined),
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  kind: z.enum(["agent_run", "tool_call", "workspace_activity", "current_evidence"]),
  title: z.string().min(1),
  /** Present on coordination rows only; what filters and groups them, whatever the title says. */
  coordination: z.enum(PROJECT_LEDGER_COORDINATION_CODES).optional(),
  summary: z.string().min(1),
  status: CodevalancheWorkspaceActivityLedgerStatusSchema,
  relatedId: z.string().min(1).nullable(),
  toolName: CodevalancheWorkspaceAgentToolNameSchema.nullable(),
  changedPaths: z.array(z.string().min(1)),
  coordinationFileDiffs: z.array(CodevalancheWorkspaceAgentCoordinationFileDiffSchema).prefault([]),
  details: z.array(CodevalancheWorkspaceActivityLedgerEntryDetailSchema),
  startedAt: z.string().datetime().nullable(),
  completedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  durationMs: z.number().int().nonnegative().nullable(),
})



export type CodevalancheWorkspaceActivityLedgerEntry = z.infer<
  typeof LedgerLineSchema
>



export const CodevalancheWorkspaceActivityLedgerReportSchema = z.object({
  workspaceId: z.string().min(1),
  workspaceName: z.string().min(1),
  sourceOfTruth: z.literal("derived_from_workspace_histories"),
  summary: z.object({
    entryCount: z.number().int().nonnegative(),
    agentRunCount: z.number().int().nonnegative(),
    toolCallCount: z.number().int().nonnegative(),
    workspaceActivityCount: z.number().int().nonnegative(),
    blockedCount: z.number().int().nonnegative(),
    warningCount: z.number().int().nonnegative(),
  }),
  entries: z.array(LedgerLineSchema),
  generatedAt: z.string().datetime(),
})



export type CodevalancheWorkspaceActivityLedgerReport = z.infer<
  typeof CodevalancheWorkspaceActivityLedgerReportSchema
>
