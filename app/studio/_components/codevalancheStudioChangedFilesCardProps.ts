import type { CodevalancheWorkspaceAssistantFileChange, CodevalancheWorkspaceCompareResult, CodevalancheWorkspaceVisualDiffContract } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheStudioAiReviewComment, CodevalancheStudioAiReviewCommentEditResult, CodevalancheStudioAiReviewCommentSaveResult, CodevalancheStudioHunkChoice } from "./containers/agentChatAiReviewDecisions"
import type { CodevalancheStudioUndoCardIdentity } from "./containers/agentChatUndoSelection"

export type ReviewEvidenceRenderer = (target: {
  runId: string
  path: string
  diffSha256: string
  afterSha256?: string | null
  hunkId: string
  createdAt: string
}) => import("react").ReactNode

export type CodevalancheStudioChangedFilesCardProps = {
  id: string
  messageId: string
  changedPaths: string[]
  changedFiles: CodevalancheWorkspaceAssistantFileChange[]
  changedFileDiffs: CodevalancheWorkspaceCompareResult["files"]
  workspaceId: string
  /** The conversation this card is being read in; kept by "Open file". */
  conversationId: string | null
  runId: string
  reviewSnapshotId?: string | null
  renderReviewEvidence?: ReviewEvidenceRenderer
  visualDiff: CodevalancheWorkspaceVisualDiffContract | null
  collapsed: boolean
  /** The durable turn row owns Undo when a journal was captured. */
  hideUndo?: boolean
  onToggle: (messageId: string) => void
  /**
   * Undo is a statement about THIS card: it hands back the identity the card
   * renders, so the request cannot be re-pointed at whatever finished last
   * (mandate 20.2, H44).
   */
  onUndo: (selection: CodevalancheStudioUndoCardIdentity) => Promise<void> | void
  onReviewFileDecision: (
    runId: string,
    path: string,
    decision: "accepted" | "rejected",
    diffSha256?: string | null,
    operationId?: string | null,
  ) => void
  onReviewHunkDecision: (
    runId: string,
    path: string,
    hunkId: string,
    decision: "accepted" | "rejected",
    diffSha256: string,
  ) => Promise<void> | void
  onApplyHunkChoices: (input: {
    runId: string
    snapshotId: string
    path: string
    diffSha256: string
    choices: readonly CodevalancheStudioHunkChoice[]
  }) => Promise<void> | void
  onReviewHunkComment: (input: {
    runId: string
    path: string
    hunkId: string
    diffSha256: string
    comment: string
  }) => Promise<CodevalancheStudioAiReviewCommentSaveResult>
  onReviewHunkCommentEdit: (input: {
    commentId: string
    expectedRevision: number
    comment: string
  }) => Promise<CodevalancheStudioAiReviewCommentEditResult>
  onReviewHunkCommentDelete: (input: {
    commentId: string
    expectedRevision: number
  }) => Promise<void> | void
  aiReviewDecisions: Record<string, "accepted" | "rejected">
  aiReviewComments: Record<string, CodevalancheStudioAiReviewComment[]>
}
