import type { z } from "zod"
import type { CodevalancheModelPreference } from "../../../ai/codevalancheModelPreference.ts"
import type {
  conversationEntryRow, conversationFileRow, conversationOriginRow, conversationReportOmitted, conversationReportRow,
  ConversationEntryExtra,
} from "../../../generated/contracts/workspace-routes/conversation-rows.ts"
import type { CodevalancheProjectsActionPresentation } from "../../../projects/codevalancheProjectsActionPresentation.ts"
import type { ProjectsAttentionDiscovery } from "../../../projects/codevalancheProjectsAttentionView.ts"
import type { CodevalancheConversationEntryAnnotations } from "../workspaceConversationMessageAnnotations.ts"
import type { CodevalancheWorkspaceAgentCoordinationFileDiff, CodevalancheWorkspaceFileDiff } from "./history.ts"
import type { CodevalancheWorkspaceReadinessStatus } from "./readiness.ts"
import type { CodevalancheWorkspaceAssistantFileChange, CodevalancheWorkspaceTemplateId } from "./shared.ts"

// Activity ledger and conversation shapes.
export type {
  CodevalancheWorkspaceActivityLedgerStatus,
  CodevalancheWorkspaceActivityLedgerEntry,
  CodevalancheWorkspaceActivityLedgerReport,
} from "./activityLedger.ts"

/**
 * The rows come from the engine's own structures (conversation-rows.ts). What is
 * tighter here is what the screen reads out of the stored JSON values: a member
 * the engine does not write, or a value it could not have written, does not compile.
 */
type Tightened<Row, Tighter extends { [Key in keyof Tighter]: Key extends keyof Row ? Row[Key] : never }> =
  Omit<Row, keyof Tighter> & Tighter

/**
 * What the saved message adds to its row (#86/#90/#75/#62: the label, the steer cut,
 * who opened the turn). The engine names the members; one it adds must be given a shape here.
 */
type SavedWithTheMessage = CodevalancheConversationEntryAnnotations & {
  hasRuntimeGeneratedNormalSuccessReceipt?: boolean
  /** A Coordinator correction taken into the agent's running turn. */
  from?: "coordinator"
  /**
   * Bounded chip summaries for submitted user messages; never content or bytes.
   * Absent `origin` means "the user attached it", so every transcript row written
   * before the outbound half existed reads back unchanged. An agent-produced row
   * carries no attachment-store id: its bytes are the workspace file named by
   * `sourcePath`, or (#200) the generated image served under `generatedImageId`.
   */
  attachments?: z.infer<typeof conversationFileRow>[]
}

export type CodevalancheWorkspaceConversationEntry = Tightened<z.infer<typeof conversationEntryRow>, {
  changedFiles: CodevalancheWorkspaceAssistantFileChange[]
  changedFileDiffs: CodevalancheWorkspaceFileDiff[]
  coordinationFileDiffs: CodevalancheWorkspaceAgentCoordinationFileDiff[]
  /** Source task/provider supplied by the server; absent for non-message events. */
  origin?: z.infer<typeof conversationOriginRow>
}> & { [Name in ConversationEntryExtra]?: SavedWithTheMessage[Name] } & {
  // Added on the client.
  projectsAttentionBlock?: CodevalancheConversationEntryAnnotations["projectsAttentionBlock"]
  projectsAction?: CodevalancheProjectsActionPresentation
}

/**
 * How long the assembled thread really is, and whether `entries` is all of it: a report
 * carries at most `entryLimit` entries (see workspaceConversationEntryBound.ts), null on
 * an export with the whole thread. Without `entryTotal` and `entriesTruncated` a bounded
 * report and a short conversation are indistinguishable, which is how the transcript, the
 * pager and the export all came to show a truncated thread as the complete one.
 *
 * `resumeOrigin`: a compact continuation has no copied rows. The link stays pinned to the
 * first user message, even when only a later page is on screen.
 *
 * `projectlessTask`: true when this conversation is a task bound to an app-managed
 * workspace rather than to one of the user's projects. The composer reads it to pick the
 * permission-mode entry point: a task with no project starts at the harness default
 * instead of inheriting a project's last used mode.
 */
type FullReport = Tightened<z.infer<typeof conversationReportRow>, {
  templateId: CodevalancheWorkspaceTemplateId
  readinessStatus: CodevalancheWorkspaceReadinessStatus
  entries: CodevalancheWorkspaceConversationEntry[]
  promptPresets: { id: string; label: string; prompt: string; intent: "generate" | "refine" | "validate" | "handoff" }[]
  /**
   * The model this conversation last chose for itself, so reopening it does
   * not fall back to the workspace-wide preference. The effort and the
   * permission mode come the same way, so the thread reopens as it ran.
   */
  modelPreference: CodevalancheModelPreference | null
}>
type Omitted = keyof typeof conversationReportOmitted

/** Reports saved before a member existed read back without it. */
export type CodevalancheWorkspaceConversationReport = Omit<FullReport, Omitted> & Partial<Pick<FullReport, Omitted>> & {
  // Added on the client.
  projectsAttentionDiscovery?: ProjectsAttentionDiscovery
}
