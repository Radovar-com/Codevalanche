import type { ReactNode } from "react"
import type { CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import type {
  CodevalancheWorkspaceActivityLedgerReport,
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceCompareResult,
  CodevalancheWorkspaceConversationReport,
  CodevalancheWorkspaceManifest,
  CodevalancheWorkspacePreviewSession,
  CodevalancheWorkspaceStudioModelPreference,
  CodevalancheWorkspaceTreeEntry,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheWorkspaceIntakeReport } from "@/lib/codevalanche/workspace/workspaceIntake.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import type { CodevalancheSideChatModelSource, CodevalancheSideChatParentModel } from "../codevalancheStudioSideChatModelRecovery"
import type { AgentChatPreviewEvidenceSubmission } from "./agentChatPreviewEvidenceSubmission"
import type { StudioComposerDraftStorageSubject } from "./studioComposerDraftStorage"

export type AgentChatContainerRenderProps = {
  currentModelSelection: CodevalancheSideChatParentModel
  /**
   * The submission's own verdict, so a preview composer keeps its draft on a
   * refusal AND can say why in the panel, where the person is looking (D3).
   * `false` only when the conversation could not even be addressed.
   */
  onSubmitPreviewEvidencePrompt: (prompt: string, attachments?: File[]) => Promise<AgentChatPreviewEvidenceSubmission | false>
  /** Appends a user-selected, already bounded terminal excerpt to the composer. */
  onAddTerminalSelectionToChat: (prompt: string) => void
  /** True on an Antigravity conversation (consumer terms): page comments go into the composer, never as a composed turn. */
  pageCommentsToComposer?: boolean
}
export type AgentChatContainerProps = {
  onSelectedVoiceModelChange?: (selection: { workspaceId: string; conversationId: string; modelId: string | null }) => void
  composerDraftStorageSubject: StudioComposerDraftStorageSubject
  workspaces: CodevalancheWorkspaceSummary[]
  selectedWorkspace: CodevalancheWorkspaceManifest
  workspaceTree?: readonly CodevalancheWorkspaceTreeEntry[]
  previewSession: CodevalancheWorkspacePreviewSession | null
  workspaceModelPreference: CodevalancheWorkspaceStudioModelPreference | null
  selectedPath: string | null
  conversationId: string
  projectScopedDraft?: boolean
  /**
   * Why this conversation cannot take a new prompt, or null when it can. Set
   * for an archived conversation, which opens read-only (D38) instead of not
   * opening at all.
   */
  readOnlyReason?: string | null
  chatHeader?: ReactNode
  /**
   * When true a maximized pane covers this conversation, which stays mounted
   * (chat state and scroll position survive) but is hidden.
   */
  sidePanelExpanded?: boolean
  /**
   * Restores the maximized pane, so the composer a new annotation chip landed
   * in is on screen (the conversation is hidden while a pane is maximized).
   */
  onRevealChatComposer?: () => void
  /** At least one pane is open beside this conversation. */
  sidePanelOpen?: boolean
  composerHostRef?: import("react").RefObject<HTMLElement|null>
  intakeReport: CodevalancheWorkspaceIntakeReport | null
  conversation: CodevalancheWorkspaceConversationReport | null
  /** A delegated worker keeps its captured run binding even while its account/catalog is unavailable. */
  preserveConversationModelChoice?: boolean
  /** Present only on the side-chat container; normal conversations keep their own selection policy. */
  sideChatModelSource?: CodevalancheSideChatModelSource
  onProjectsAttentionMaterialized?: () => void
  agentLoopHistory: CodevalancheWorkspaceAgentLoopRun[]
  /**
   * HISTORY THAT COULD NOT BE READ (review finding 3). `historyIncomplete` means
   * older entries are known to exist and the last page that would have brought
   * them failed; the transcript says so and offers the retry, which is the manual
   * half of the loader's bounded automatic backoff.
   */
  historyIncomplete?: boolean
  historyOlderRemaining?: number
  onRetryHistory?: () => void
  /** History on demand (9 Oct 2026): the page the reader's climb asked for is out; how to ask for one, or for all. */
  historyLoading?: boolean
  onRequestOlderHistory?: () => void
  onRequestWholeHistory?: () => void
  activityLedger: CodevalancheWorkspaceActivityLedgerReport | null
  latestReviewCompare: CodevalancheWorkspaceCompareResult | null
  latestReviewRunId: string | null
  latestWorkspaceSnapshotId: string | null
  projectContext?: { projectId: string; specId: string | null } | null
  setError: (message: CodevalancheStudioDisplayMessage | null) => void
  onOpenCodeReview?: (path: string | null) => void
  onConversationRunStateChange?: (conversationId: string, state: "running" | "completed" | "idle") => void
  onProjectsActionChanged?: () => void
  /** A mounted delegated worker's scoped native lifecycle changed outside this composer. */
  externalConversationRevision?: string | null
  /** The exact run addressed by a request link in the project worker pane. */
  requestedNativeRunId?: string | null
  /** Opens a queued follow-up in the side chat. Owned by the shell. */
  onOpenQueuedPromptInSideChat?: (promptId: string) => void
  children: (props: AgentChatContainerRenderProps) => ReactNode
}
