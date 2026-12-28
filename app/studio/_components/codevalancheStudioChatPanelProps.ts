import type { CodevalancheComposerFollowUpCapability } from "@/lib/ai/codevalancheComposerFollowUpContract"
import type { CodevalancheComposerExecutionContext } from "@/lib/codevalanche/workspace/workspaceExecutionContext"
import type { CodevalancheStudioAiReviewCommentEditResult, CodevalancheStudioAiReviewCommentSaveResult } from "./containers/agentChatAiReviewDecisions"
import type { CodevalancheStudioComposerSteerStatus } from "./codevalancheStudioComposerFollowUpNoticeModel"
import type { CodevalancheStudioNativePermissionDiscoveryStatus, CodevalancheStudioNativePermissionVocabulary } from "./codevalancheStudioNativePermissionModel"
import type { Dispatch, FormEvent, ReactNode, RefObject, SetStateAction } from "react"
import type { CodevalancheHarnessId } from "@/lib/ai/codevalancheHarnessRegistry"
import type { CodevalancheProviderDriverId } from "@/lib/ai/providerIdentity.ts"
import type { CodevalancheProviderConnectionEntry } from "@/lib/ai/codevalancheProviderConnections"
import type { CodevalancheProviderCatalogState } from "./CodevalancheStudioModelPicker"
import type { CodevalancheStudioHarnessAvailability } from "@/app/studio/_components/codevalancheStudioStartHarnessModel"
import type {
  ChatModelIntelligenceLevel,
  CodevalancheChatModelOption,
  CodevalancheChatModelsStatus,
  CodevalancheStudioModelPickerAnchor,
} from "@/app/studio/_components/CodevalancheStudioModelPicker"
import type { CodevalancheDesktopAgentRevertUiState } from "@/app/studio/_components/containers/codevalancheDesktopAgentRevertState"
import type { CodevalancheStudioUndoCardIdentity } from "@/app/studio/_components/containers/agentChatUndoSelection"
import type { CodevalancheStudioWorkspaceRevisionNotice } from "@/app/studio/_components/workspaceRevisionNoticeModel"
import type {
  CodevalancheStudioBackgroundWorkActionKind,
  CodevalancheStudioBackgroundWorkRow,
} from "@/app/studio/_components/codevalancheStudioBackgroundWorkActions.ts"
import type {
  StudioChatRunLocalEntry,
  StudioChatPlanState,
} from "@/app/studio/_state/studioReducer"
import type { CodevalancheGoalRecord } from "@/lib/agent/codevalancheAgentRuntimeContracts.ts"
import type { CodevalancheAgentUserQuestionAnswers } from "@/lib/agent/codevalancheAgentWireTypes.ts"
import type {
  CodevalancheNativePermission,
  CodevalancheNativePermissionCatalog,
} from "@/lib/ai/codevalancheNativePermission.ts"
import type {
  CodevalancheAgentStudioProjection,
  CodevalancheAgentStudioRunHistoryItem,
} from "@/lib/agent/codevalancheAgentStudioProjection"
import type { CodevalancheWorkspaceIntakeReport } from "@/lib/codevalanche/workspace/workspaceIntake.ts"
import type {
  CodevalancheWorkspaceActivityLedgerReport,
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceAgentRequestMode,
  CodevalancheWorkspaceCompareResult,
  CodevalancheWorkspaceRunningReview,
  CodevalancheWorkspaceConversationReport,
  CodevalancheWorkspaceManifest,
  CodevalancheWorkspaceTreeEntry,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import type {
  CodevalancheStudioChatModelNotice,
  CodevalancheStudioChatPendingAttachment,
  CodevalancheStudioQueuedPrompt,
} from "./codevalancheStudioChatPanelShared"
import type {
  CodevalancheStudioProviderUsageLimitFlag,
  CodevalancheStudioUsageLimitWarningView,
} from "./containers/codevalancheDesktopUsageLimitWarning.ts"
import type { CodevalancheComposerFastModeSubmission } from "./codevalancheComposerFastModeBinding.ts"
import type { AgentChatLiveSettingOutcome } from "./containers/agentChatLiveNativePermission"

export type CodevalancheStudioChatPanelProps = {
  arcadeCurrent?: () => boolean
  nativePermissionHasPendingSelection?: boolean
  dismissPermissionSaveError?: () => void
  claudeResume?: import("./claudeResume").ClaudeResumeOffer | null
  composerDraftStorageSubject?: { tenantId: string; userId: string }
  selectedWorkspace: CodevalancheWorkspaceManifest | null
  workspaceTree?: readonly CodevalancheWorkspaceTreeEntry[]
  workspaces: CodevalancheWorkspaceSummary[]
  conversationId: string
  projectScopedDraft?: boolean
  /**
   * Why the composer cannot take a new prompt, or null when it can. An
   * archived conversation opens read-only rather than not opening (D38): the
   * transcript, files and run history are all still readable.
   */
  readOnlyReason?: string | null
  intakeReport: CodevalancheWorkspaceIntakeReport | null
  conversation: CodevalancheWorkspaceConversationReport | null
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
  /**
   * HISTORY ON DEMAND (9 Oct 2026). Older pages are read when the reader climbs
   * to the start of the transcript: `historyLoading` is the one page that climb
   * has in flight (a quiet grey line at the top), and `onRequestWholeHistory` is
   * what select-all and find ask for, since they are about the whole thread.
   */
  historyLoading?: boolean
  onRequestWholeHistory?: () => void
  activityLedger: CodevalancheWorkspaceActivityLedgerReport | null
  latestRun: CodevalancheWorkspaceAgentLoopRun | null
  /** The active run's declared plan (from the plan_ready stream event); drives the run-plan HUD. */
  runPlan: StudioChatPlanState
  showInitialBrief: boolean
  pendingPrompt: string | null
  pendingPromptCreatedAt: string | null
  pendingPromptAttachments: CodevalancheStudioChatPendingAttachment[]
  /**
   * The provider driver this conversation's pending turn was bound to when it
   * was sent (its draft's `modelChoice.driverId`). The Working mark names the
   * run by it until the run's own record is read — never by the composer,
   * which on a conversation switch still shows the previous conversation's.
   */
  pendingPromptProviderDriverId?: CodevalancheProviderDriverId | null
  queuedPrompts: CodevalancheStudioQueuedPrompt[]
  localEntries: StudioChatRunLocalEntry[]
  workspaceRevisionNotice: CodevalancheStudioWorkspaceRevisionNotice | null
  chatModelNotices: CodevalancheStudioChatModelNotice[]
  desktopAgentProjection: CodevalancheAgentStudioProjection | null
  admittedDesktopRunId?: string | null
  contextOccupancySnapshot: {
    occupancy: NonNullable<CodevalancheAgentStudioProjection["contextOccupancy"]>
    status: "live" | "completed"
  } | null
  desktopAgentRunHistory: CodevalancheAgentStudioRunHistoryItem[]
  /** Standing usage-limit warning for the selected model's provider, or null. */
  usageLimitWarning: CodevalancheStudioUsageLimitWarningView | null
  onDismissUsageLimitWarning: () => void
  /** Per-provider reached flags for the model picker; dismissal-independent. */
  providerUsageLimitFlags: Readonly<Record<string, CodevalancheStudioProviderUsageLimitFlag>>
  /** What a message typed DURING this run will do; null hides the notice. */
  followUpCapability: CodevalancheComposerFollowUpCapability | null
  /** Messages already handed to this run, oldest first, with how far each got. */
  followUpSteers: readonly CodevalancheStudioComposerSteerStatus[]
  /** The active harness, so the notice can name who will hear the message. */
  followUpHarnessLabel: string | null
  activeGoal: CodevalancheGoalRecord | null
  conversationGoals: CodevalancheGoalRecord[]
  goalListVisible: boolean
  goalNowMs: number
  goalActionPending: "set" | "complete" | "pause" | "resume" | "stop" | null
  onCancelDesktopAgentRun: () => void
  continueAlternateModel?: import("./containers/useAlternateModelContinuation").AlternateModelContinuationHandle
  /** H112: answers `"did_not_start"` when the choice did not happen, so the row can say so. */
  onRecoverDesktopAgentRun: (decision: "continue" | "verify" | "repeat" | "stop") =>
    "did_not_start" | "outcome_unknown" | void | Promise<"did_not_start" | "outcome_unknown" | void>
  onSubmitDesktopAgentUserQuestion: (answers: CodevalancheAgentUserQuestionAnswers) => void | Promise<void>
  /** n10 V5: Accept, Decline or Cancel on an MCP server's form or link; a field the server refused comes back named. */
  onAnswerDesktopAgentElicitation?: (answer: import("@/lib/agent/codevalancheAgentWireTypes").CodevalancheAgentElicitationAnswer) =>
    Promise<import("./CodevalancheStudioElicitationCard").CodevalancheStudioElicitationSendResult>
  onApproveDesktopAgentApproval: (approvalId: string, scope: string, options?: { batched?: boolean }) => void | Promise<void>
  onDenyDesktopAgentApproval: (approvalId: string, scope: string, reason?: string) => void | Promise<void>
  onPauseActiveGoal: () => void
  onCompleteActiveGoal: () => Promise<boolean>
  onResumeActiveGoal: () => void
  onStopActiveGoal: () => void
  /**
   * Sets this conversation's goal (or replaces the active one's objective);
   * resolves `ok` once the server holds it. Optional so a surface with no
   * goal controller offers no goal entry instead of a dead one.
   */
  onSetConversationGoal?: (objective: string) => Promise<{ ok: boolean; placedInComposer?: boolean }>
  desktopAgentRevertState: CodevalancheDesktopAgentRevertUiState | null
  runningStatusLabel: string
  runningMode: CodevalancheWorkspaceAgentRequestMode
  runningElapsedMs: number
  latestReviewCompare: CodevalancheWorkspaceCompareResult | null
  runningReviewCompare: CodevalancheWorkspaceRunningReview | null
  copiedChatMessageId: string | null
  collapsedChangedFilesByMessageId: Record<string, boolean>
  showScrollToBottom: boolean
  chatScrollRef: RefObject<HTMLDivElement | null>
  anchorSpacerRef: RefObject<HTMLDivElement | null>
  chatInputRef: RefObject<HTMLTextAreaElement | null>
  agentPrompt: string
  /**
   * Canonical composer reference spellings for the next turn, owned by the
   * container exactly like `agentPrompt` is. The panel renders and edits them;
   * it does not own them, because a reference has to reach the durable draft
   * and has to disappear on a conversation switch.
   */
  composerReferences: readonly string[]
  onChangeComposerReferences: (spellings: readonly string[]) => void
  /** Local transcript input for a chars-per-token estimate; never provider occupancy. */
  pendingAttachments: CodevalancheStudioChatPendingAttachment[]
  /**
   * The elements marked in the Browser panel's annotate mode, as chips the
   * container renders; the composer places them above the attachments.
   */
  composerAnnotationChips?: ReactNode
  /** Annotation wave 1: a chip carries a note written on the page, so Send has words to send even with the box empty. */
  composerHasAnnotationNotes?: boolean
  isSubmittingPrompt: boolean
  isRunningAgent: boolean
  /** A recovery Continue is starting its replacement before that run has an id. */
  recoveryContinuePending?: boolean
  /** Reads the synchronous pending command for Escape before React's next render. */
  isRecoveryContinuePendingNow?: () => boolean
  /** Reads an initial Send awaiting admission before React publishes a running row. */
  isPendingInitialStartNow?: () => boolean
  /**
   * Composer skill selection, already validated against the current workspace,
   * conversation and model by the container. `null` means nothing is selected.
   */
  chatModelPickerAnchor: CodevalancheStudioModelPickerAnchor | null
  chatModelPickerRef: RefObject<HTMLDivElement | null>
  chatModelsStatus: CodevalancheChatModelsStatus
  /** An empty conversation nobody chose a model for: a held Send takes the one it opens on, as in New task. */
  hasNoModelOfItsOwn?: boolean
  availableChatModelIntelligenceSet: ReadonlySet<ChatModelIntelligenceLevel>
  /**
   * Which harnesses this computer can actually run, projected from the runtime
   * inventory. Passed through to the model picker; `null` keeps every row
   * silent, which is what an unanswered inventory honestly supports.
   */
  chatModelHarnessAvailability?: ReadonlyMap<CodevalancheHarnessId, CodevalancheStudioHarnessAvailability> | null
  /**
   * The typed per-provider connection verdicts the models authority published,
   * carried verbatim. The composer reads them to say WHY a selected model
   * cannot run; until this prop existed the models response declared them and
   * nothing in Studio rendered a single one (audit 2026-09-11 #13).
   */
  providerConnections?: readonly CodevalancheProviderConnectionEntry[] | null
  /**
   * 4B.1's per-provider catalog states, carried through to the picker so it can
   * name the provider that is still loading, stale or refusing instead of simply
   * showing a shorter list. Presentation only.
   */
  providerCatalogs?: readonly CodevalancheProviderCatalogState[] | null
  /**
   * The row a conversation with no recorded model opens on — the terminal rung
   * of the precedence chain. Passed down so the picker's "Default" badge and
   * the composer's own fallback can never name two different models.
   */
  defaultChatModelId?: string | null
  chatModelFallbackNote: string
  /** R3-13 (lane B4): the model list is empty because its read failed, not because nothing is connected. */
  chatModelsLoadFailed?: boolean
  onRetryChatModels?: () => void
  chatModelPickerOpen: boolean
  orderedChatModelOptions: CodevalancheChatModelOption[]
  /** Read-only inputs from the same native selection owner as the handler. */
  nativeChatModelOptions?: readonly CodevalancheChatModelOption[]
  chatModelAccountSelections?: Readonly<Record<string, string>>
  selectedChatModel: CodevalancheChatModelOption | null
  /** Whose reasoning levels the effort control offers: the model above, or a connected agent's. */
  selectedEffortModel: CodevalancheChatModelOption | null
  composerExecutionContext?: CodevalancheComposerExecutionContext
  onChangeComposerExecutionContext?: (context: CodevalancheComposerExecutionContext) => void
  nativePermissionCatalog: CodevalancheNativePermissionCatalog | null
  nativePermissionDiscoveryStatus: CodevalancheStudioNativePermissionDiscoveryStatus
  nativePermissionPolicyReady: boolean
  nativePermissionVocabulary: CodevalancheStudioNativePermissionVocabulary | null
  nativePermissionPreferredProfileId: string | null
  nativePermission: CodevalancheNativePermission | null
  onSelectNativePermission: (permission: CodevalancheNativePermission) => void
  onRetryNativePermissionDiscovery: () => void
  /** What happened to a permission, effort or model picked while a run works (owner, 14 Oct 2026). */
  liveSettingNote?: AgentChatLiveSettingOutcome | null
  selectedChatModelId?: string
  selectedChatRunModelChoice?: import("../../../lib/ai/codevalancheProviderContracts.ts").CodevalancheRunModelChoice
  configuredConnectionInventory?: import("../../../lib/ai/codevalancheConfiguredConnections.ts").CodevalancheConfiguredConnectionInventory | null
  onSelectChatRunModelChoice?: (choice: import("../../../lib/ai/codevalancheProviderContracts.ts").CodevalancheRunModelChoice, modelId?: string) => void
  selectedChatModelIntelligence: ChatModelIntelligenceLevel | null
  selectedChatModelIntelligenceLabel: string
  selectedChatModelShortLabel: string
  selectedChatModelTriggerShortLabel: string
  chatModelTriggerLabel: string
  chatModelTriggerTitle: string
  chatModelPickerView: "root" | "models"
  /**
   * Desktop shell present. Read by the composer's attachment affordance: Codex
   * and Claude Code CLI accept attachments only on an authorized Full Access
   * desktop route, so the answer is not a property of the model id alone.
   */
  desktopModeEnabled: boolean
  onScroll: () => void
  /** A wheel turned upward at the start of the transcript asks for older history. */
  onWheel?: (event: { deltaY: number }) => void
  onScrollToBottom: (behavior?: ScrollBehavior) => void
  onReviewRunningChanges: () => void
  onRunAgentLoop: ((
    event: FormEvent<HTMLFormElement>,
    fastModeSubmission: CodevalancheComposerFastModeSubmission | null,
    submissionContext?: StudioChatSubmissionContext,
  ) => void | Promise<"accepted" | "busy" | "refused" | void>) & {
    generateGame?: (
      request: import("@/lib/contracts/arcade/hostContract.ts").ArcadeNativeGameRequest,
      fastMode: CodevalancheComposerFastModeSubmission | null,
      executionContext: CodevalancheComposerExecutionContext,
    ) => Promise<import("@/lib/contracts/arcade/hostContract.ts").ArcadeAdmission>
    /** A native entry can take the form event directly. Other transports supply their own submit. */
    forForm?: (prepare: StudioChatFormPreparation) => (event: FormEvent<HTMLFormElement>) => void
  }
  onComposerValidationError: (message: string) => void
  onQueueAgentPrompt: (fastModeSubmission: CodevalancheComposerFastModeSubmission | null) => void
  renderWaitingMessageActions?: (row: CodevalancheStudioQueuedPrompt) => ReactNode
  onRemoveQueuedPrompt: (promptId: string) => void
  onMoveQueuedPrompt: (promptId: string, directionOrIndex: "up" | "down" | number) => void
  onMakeQueuedPromptNext: (promptId: string) => void
  /**
   * Delivers a queued follow-up into the RUNNING agent now, through the live
   * steer door, and drops it from the queue once the harness has it. Optional:
   * surfaces without a live run to steer (side chat, annotation bench) omit
   * it and the row's Steer control stays off.
   */
  onSteerQueuedPrompt?: (promptId: string) => void
  /** The user's decision on a Steer delivery that can no longer be confirmed. */
  onResendQueuedSteer?: (promptId: string) => void
  onDiscardQueuedSteer?: (promptId: string) => void
  onEditQueuedPrompt: (promptId: string) => void
  onClearQueuedPrompts: () => void
  /** Retry a queued follow-up that refused to start after the whole drain budget. */
  onRetryQueuedPrompt?: (promptId: string, previousFailureRowId?: string) => void
  queueMigrationConflict?: boolean
  onResolveQueueMigrationConflict?: (choice: "keep_server" | "enqueue_legacy") => void
  /**
   * Opens the Subagents side panel, optionally straight to one agent.
   *
   * Optional because the transcript is rendered in surfaces that have no side
   * panel to open (the side chat, the annotation bench). There the summary row
   * still renders; it just is not a link.
   */
  /** The run the workspace-scoped latest review belongs to, when resolvable. */
  latestReviewRunId: string | null
  /** Opens a queued follow-up in the side chat. Omitted where there is no side chat. */
  onOpenQueuedPromptInSideChat?: (promptId: string) => void
  onRefreshWorkspaceRevisionNotice: () => void
  onDismissWorkspaceRevisionNotice: () => void
  /** W2-A04: what is holding the turn, and the three things to do about it. */
  backgroundWorkRow?: CodevalancheStudioBackgroundWorkRow | null
  onBackgroundWorkAction?: (kind: CodevalancheStudioBackgroundWorkActionKind) => void | Promise<void>
  onChangeAgentPrompt: (value: string) => void
  onRecoverRejectedComposerText: (text: string) => string
  /** Captures this render's conversation; late dictation writes its original draft. */
  onAppendVoiceTranscript?: (text: string) => string | void
  /** Live dictation: rewrites the same owner's draft with `compose` as words arrive. */
  onApplyVoiceDictation?: (compose: (draft: string) => string) => string | void
  dictationOwnerId?: string
  onAddAttachmentFiles: (
    files: File[] | FileList,
    options?: import("./containers/useStudioChatAttachments.ts").StudioChatAttachmentAddOptions,
  ) => void
  /** A picked file too large for a message. True when it was offered to the video editor instead. */
  onOfferLargeAttachment?: (file: { readonly name: string; readonly size: number }) => boolean
  onRemoveAttachment: (localId: string) => void
  /**
   * Q64: what the desktop file picker could not add (too large, too many,
   * unreadable) or that it could not open. Shown in the attachment notice slot.
   */
  onAttachmentPickerNotice?: (message: string) => void
  attachmentFeedback?: string | null
  attachmentCapabilityNotice?: "localModelCannotSeeImages" | null
  onDismissAttachmentFeedback: () => void
  onDismissAttachmentCapabilityNotice?: () => void
  /** Resolves false when the clipboard refused (the Copy buttons ignore it; `/copy` keeps its draft). */
  onCopyChatMessage: (messageId: string, body: string) => void | boolean | Promise<boolean | void>
  onBranchChatMessage: (messageId: string, body: string, run: CodevalancheWorkspaceAgentLoopRun | null) => void
  lifecycleAction?: {
    messageId: string
    kind: "branch"
  } | null
  onToggleChangedFiles: (messageId: string) => void
  /**
   * The changed-files card hands its own identity to Undo (mandate 20.2, H44),
   * so the type has to survive the whole pass-through, not stop at the panel.
   */
  onUndoChangedFiles: (selection: CodevalancheStudioUndoCardIdentity) => Promise<void> | void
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
    choices: ReadonlyArray<{
      hunkId: string
      decision: "accepted" | "rejected"
    }>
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
  aiReviewComments: Record<string, Array<{ id: string; comment: string; createdAt: string; revision: number }>>
  onStopAgentRun: () => void
  onSetChatModelPickerOpen: Dispatch<SetStateAction<boolean>>
  onSelectChatModelIntelligence: (level: ChatModelIntelligenceLevel) => void
  onSelectChatModelWithIntelligence: (modelId: string, level: ChatModelIntelligenceLevel) => void
  onSelectChatModelId: (id: string) => void
  onSetChatModelPickerView: Dispatch<SetStateAction<"root" | "models">>
  onCreateConversationInWorkspace: (workspaceId: string, summaryDraft?: string) => Promise<void> | void
}

export type StudioChatFormPreparation = (event: FormEvent<HTMLFormElement>) => {
  fastMode: CodevalancheComposerFastModeSubmission | null
  context: StudioChatSubmissionContext
} | undefined

export type StudioChatSubmissionContext = {
  voice?: true
  /** A spoken follow-up has its own payload. The current draft and its files stay in the box. */
  coordinatorVoice?: { workspaceId: string; conversationId: string; body: string }
  playbackPlace?: import("../../../lib/contracts/voice/codevalancheVoiceReplyContract.ts").VoicePlaybackPlace
  githubTaskContext?: string
  onTaskAdmitted?: (conversationKey: string) => void
  executionContext?: CodevalancheComposerExecutionContext
  capturedAt?: string
  onConversationMaterialized?: (input: { workspaceId: string; fromConversationId: string; toConversationId: string }) => void
  /** Told where an accepted message went: steered into the running agent, queued behind it, or run. */
  onRouted?: (route: "steer" | "queue" | "run", steer?: { runId: string; steerId: string }) => void
  /** Told when a refused spoken message stands in the chat with its own Send again. */
  onKeptInChat?: () => void
  /** Stop (or Esc) pressed with words in the box: stop the turn and send them as the next one. */
  redirect?: true
  /** When Stop was pressed, independently of the staged message's timestamp. */
  stopPressedAt?: string
  /** Sent with the other send key (Ctrl+Enter) during a run: the opposite of the Steer/Queue setting, for this message only. */
  followUpAlternate?: true
}
