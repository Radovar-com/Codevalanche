import { CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT } from "./shared.ts"
import { z } from "zod"
import { PROJECT_LEDGER_COORDINATION_CODES } from "../../../generated/contracts/wire-constants/wire-constants.ts"
import { CodevalancheWorkspaceAgentCoordinationFileDiffSchema, CodevalancheWorkspaceFileDiffSchema } from "./history.ts"
import { CodevalancheWorkspaceReadinessStatusSchema } from "./readiness.ts"
import { CodevalancheWorkspaceAgentToolNameSchema, CodevalancheWorkspaceAssistantFileChangeSchema, CodevalancheWorkspaceTemplateIdSchema } from "./shared.ts"
import { SourceDecisionDiagnosticsReportSummarySchema } from "./source-decision-diagnostics.ts"
import { CodevalancheConversationEntryAnnotationFields } from "../workspaceConversationMessageAnnotations.ts"
import { CodevalancheModelPreferenceSchema } from "../../../ai/codevalancheModelPreference.ts"
import { CodevalancheProjectsActionPresentationSchema } from "../../../projects/codevalancheProjectsActionPresentation.ts"
import { ProjectsAttentionDiscoverySchema } from "../../../projects/codevalancheProjectsAttentionView.ts"

// Activity ledger, conversation, and delivery schemas.
const CodevalancheWorkspaceActivityLedgerStatusSchema = z.enum([
  "neutral",
  "pass",
  "warn",
  "blocked",
])



export type CodevalancheWorkspaceActivityLedgerStatus = z.infer<
  typeof CodevalancheWorkspaceActivityLedgerStatusSchema
>



const CodevalancheWorkspaceActivityLedgerEntryKindSchema = z.enum([
  "agent_run",
  "tool_call",
  "workspace_activity",
  "current_evidence",
])

const CodevalancheWorkspaceActivityLedgerEntryDetailSchema = z.object({
  label: z.string().min(1),
  value: z.string().min(1),
  status: CodevalancheWorkspaceActivityLedgerStatusSchema.nullable(),
})

const CodevalancheWorkspaceActivityLedgerEntrySchema = z.object({
  projectsAction: CodevalancheProjectsActionPresentationSchema.optional().catch(undefined),
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  kind: CodevalancheWorkspaceActivityLedgerEntryKindSchema,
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
  typeof CodevalancheWorkspaceActivityLedgerEntrySchema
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
  entries: z.array(CodevalancheWorkspaceActivityLedgerEntrySchema),
  generatedAt: z.string().datetime(),
})



export type CodevalancheWorkspaceActivityLedgerReport = z.infer<
  typeof CodevalancheWorkspaceActivityLedgerReportSchema
>



const CodevalancheWorkspaceConversationEntryAttachmentSchema = z.object({
  id: z.string().min(1),
  batchId: z.string().min(1).optional(),
  fileName: z.string().min(1),
  mimeType: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  kind: z.enum(["image", "document"]),
  // Absent means "the user attached it", so every transcript row written
  // before the outbound half existed reads back unchanged. An agent-produced
  // row carries no attachment-store id: its bytes are the workspace file named
  // by `sourcePath`.
  origin: z.enum(["user", "agent"]).optional(),
  sourcePath: z.string().min(1).max(1024).optional(),
  // #200: a generated image, served by the generated-image route under this id.
  generatedImageId: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
})

/** Server-derived provenance for transcript rows copied from another task. */
const CodevalancheWorkspaceConversationEntryOriginSchema = z.object({
  taskId: z.string().min(1).max(160),
  providerId: z.string().min(1).max(80).nullable(),
  /** The source conversation's title, when it could be looked up (forks). */
  taskTitle: z.string().min(1).max(120).optional(),
}).strict()

export const CodevalancheWorkspaceConversationEntrySchema = z.object({
  projectsAction: CodevalancheProjectsActionPresentationSchema.optional().catch(undefined),
  id: z.string().min(1),
  kind: z.enum(["system", "user", "agent", "artifact"]),
  title: z.string().min(1),
  body: z.string().min(1),
  status: z.enum(["neutral", "success", "warning", "blocked"]),
  hasRuntimeGeneratedNormalSuccessReceipt: z.boolean().optional(),
  changedPaths: z.array(z.string().min(1)),
  changedFiles: z.array(CodevalancheWorkspaceAssistantFileChangeSchema).prefault([]),
  changedFileDiffs: z.array(CodevalancheWorkspaceFileDiffSchema).prefault([]),
  coordinationFileDiffs: z.array(CodevalancheWorkspaceAgentCoordinationFileDiffSchema).prefault([]),
  relatedId: z.string().min(1).nullable(),
  /** Source task/provider supplied by the server; absent for non-message events. */
  origin: CodevalancheWorkspaceConversationEntryOriginSchema.optional(),
  createdAt: z.string().datetime(),
  /** Bounded chip summaries for submitted user messages; never content or bytes. */
  attachments: z.array(CodevalancheWorkspaceConversationEntryAttachmentSchema)
    .max(CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT)
    .optional(),
  /** #86/#90/#75/#62: the stored row's label, steer cut and who opened the turn (all optional). */
  ...CodevalancheConversationEntryAnnotationFields,
})



export type CodevalancheWorkspaceConversationEntry = z.infer<
  typeof CodevalancheWorkspaceConversationEntrySchema
>



const CodevalancheWorkspacePromptPresetSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  prompt: z.string().min(1),
  intent: z.enum(["generate", "refine", "validate", "handoff"]),
})



export type CodevalancheWorkspacePromptPreset = z.infer<typeof CodevalancheWorkspacePromptPresetSchema>



export const CodevalancheWorkspaceConversationReportSchema = z.object({
  projectsAttentionDiscovery: ProjectsAttentionDiscoverySchema.optional().catch(undefined),
  workspaceId: z.string().min(1),
  workspaceName: z.string().min(1),
  templateId: CodevalancheWorkspaceTemplateIdSchema,
  readinessStatus: CodevalancheWorkspaceReadinessStatusSchema,
  entries: z.array(CodevalancheWorkspaceConversationEntrySchema),
  /**
   * How long the assembled thread really is, and whether `entries` is all of
   * it. A report carries at most `entryLimit` entries (see
   * workspaceConversationEntryBound.ts); without these two fields a bounded
   * report and a short conversation are indistinguishable, which is how the
   * transcript, the pager and the export all came to show a truncated thread as
   * the complete one. Optional so a report serialized before they existed still
   * parses.
   */
  entryTotal: z.number().int().nonnegative().optional(),
  entryLimit: z.number().int().positive().nullable().optional(),
  entriesTruncated: z.boolean().optional(),
  promptPresets: z.array(CodevalancheWorkspacePromptPresetSchema),
  generatedAt: z.string().datetime(),
  /**
   * The model this conversation last chose for itself, so reopening it does
   * not fall back to the workspace-wide preference. Absent on reports built
   * before the field existed.
   */
  modelId: z.string().nullable().optional(),
  modelPreference: CodevalancheModelPreferenceSchema.nullable().optional(),
  reasoningEffort: z.string().nullable().optional(),
  /**
   * The permission mode this conversation last chose, carried the same way as
   * the model choice so reopening the thread restores the mode it ran under.
   */
  permissionMode: z.string().nullable().optional(),
  /**
   * True when this conversation is a task bound to an app-managed workspace
   * rather than to one of the user's projects. The composer reads it to pick
   * the permission-mode entry point: a task with no project starts at the
   * harness default instead of inheriting a project's last used mode.
   */
  projectlessTask: z.boolean().optional(),
})



export type CodevalancheWorkspaceConversationReport = z.infer<
  typeof CodevalancheWorkspaceConversationReportSchema
>



const CodevalancheWorkspaceDeliveryArtifactSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  filename: z.string().min(1),
  apiPath: z.string().min(1),
  contentType: z.string().min(1),
  required: z.boolean(),
  location: z.enum(["archive_member", "external_bundle"]),
})



export type CodevalancheWorkspaceDeliveryArtifact = z.infer<typeof CodevalancheWorkspaceDeliveryArtifactSchema>



const CodevalancheWorkspaceDeliveryActionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  href: z.string().min(1),
  kind: z.enum(["open", "download", "run"]),
  status: z.enum(["available", "blocked", "recommended"]),
})

export const CodevalancheWorkspaceDeliveryReportSchema = z.object({
  workspaceId: z.string().min(1),
  workspaceName: z.string().min(1),
  overallStatus: CodevalancheWorkspaceReadinessStatusSchema,
  readyForDeveloperReview: z.boolean(),
  readyForZipHandoff: z.boolean(),
  reviewSummary: z.object({
    blockingCount: z.number().int().nonnegative(),
    warningCount: z.number().int().nonnegative(),
    checkStatus: z.enum(["pass", "fail", "skipped", "not_run"]),
    readinessGateStatus: z.enum(["pass", "warn", "blocked"]),
    patchAvailable: z.boolean(),
    routeCount: z.number().int().nonnegative(),
    tier1WarningCount: z.number().int().nonnegative(),
    stabilizationRunCount: z.number().int().nonnegative(),
    latestStabilizationStatus: CodevalancheWorkspaceReadinessStatusSchema.nullable(),
    latestAgentPreflightStatus: z.enum(["pass", "warn", "blocked"]).nullable(),
    latestAgentHighRiskWriteCount: z.number().int().nonnegative(),
    latestAgentRejectedWriteCount: z.number().int().nonnegative(),
    latestAgentReadBeforeWriteWarningCount: z.number().int().nonnegative(),
    latestAgentIntakeAlignmentWarningCount: z.number().int().nonnegative(),
    latestAgentParallelSpecRejectionCount: z.number().int().nonnegative(),
    sourceDecisionSummary: SourceDecisionDiagnosticsReportSummarySchema,
  }),
  actions: z.array(CodevalancheWorkspaceDeliveryActionSchema),
  artifacts: z.array(CodevalancheWorkspaceDeliveryArtifactSchema),
  generatedAt: z.string().datetime(),
})



export type CodevalancheWorkspaceDeliveryReport = z.infer<typeof CodevalancheWorkspaceDeliveryReportSchema>
