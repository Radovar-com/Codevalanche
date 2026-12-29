import type { StudioChatState } from "@/app/studio/_state/studioReducer"
import type { CodevalancheNativePermission } from "@/lib/ai/codevalancheNativePermission.ts"
import type { CodevalancheComposerSteerAttempt, CodevalancheComposerSteerDelivery } from "@/lib/ai/codevalancheComposerFollowUpContract"
import type { AgentChatContainerProps } from "./AgentChatContainer"
import type { StudioActiveRunRegistry, StudioRunAuthorityFence } from "./useStudioRunController"
import type { AgentChatFailedSendRetryMarkers } from "./agentChatFailedSendRetryMarker"
import type { AgentChatMaterializingDrafts } from "./agentChatMaterializingFollowUp.ts"
import type { AgentChatComposerStopTarget } from "./agentChatStopRunActions"
import type { StudioFeedbackToastState } from "./useAgentChatRunningReview"
import type { AgentChatSubmitSlots } from "./agentChatSubmitAdmissionActions"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import type { AgentChatComposerRunTarget } from "./agentChatRunActivity.ts"
import type { AgentChatSteerPresentation } from "./agentChatSteerPresentation"
import type { AgentChatComposerSteerAttemptsByConversation } from "./agentChatComposerSteerReceiptState"
import type { appendCodevalancheFigmaContextPrompt, CodevalancheFigmaContext } from "@/lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts"
import type {
  AgentChatSteerRecheckSchedule,
} from "./agentChatSteerAutoRecheck"

type SubmitEntryBoxOwner = ReturnType<typeof import("./useStudioComposerDraft").useStudioComposerDraft>
type SubmitEntryFollowUpActions = ReturnType<typeof import("./agentChatFollowUpQueueActions").createAgentChatFollowUpQueueActions>
type SubmitEntryPreviewActions = ReturnType<typeof import("./agentChatPreviewAnnotationActions").createAgentChatPreviewAnnotationActions>
type SubmitEntryAdmission = ReturnType<typeof import("./agentChatSubmitAdmissionActions").createAgentChatSubmitAdmissionActions>
type SubmitEntryNativeDiscovery = ReturnType<typeof import("./useAgentChatNativePermissionState").useAgentChatNativePermissionDiscovery>["permissionDiscovery"]

/** What the composer hands to the function that sends a message. */
export type AgentChatSubmitEntryPorts = {
  input: Partial<Pick<AgentChatContainerProps, "selectedWorkspace" | "preserveConversationModelChoice" | "sideChatModelSource">> & Pick<AgentChatContainerProps, "conversationId" | "setError" | "readOnlyReason">
  isEditingQueuedPrompt?: () => boolean
  /** Informational only since B3: recovery never holds a submit. */
  isSteerOutboxRecovering?: () => boolean
  /**
   * B2/B13: the steered message's entry, line and box, bound to its own
   * conversation. Given whole by narrow tests; built from the four ports
   * below in the container; absent, the box is driven through `dispatch`.
   */
  steerPresentation?: AgentChatSteerPresentation
  getConversationChatState?: (conversationKey: string) => StudioChatState
  dispatchChatActionForConversation?: (conversationKey: string, action: import("@/app/studio/_state/studioReducer").StudioAction) => void
  patchStoredComposerDraft?: SubmitEntryBoxOwner["patchStoredComposerDraft"]
  activeConversationKeyRef?: { current: string }
  setComposerSteerAttemptsByConversation?: (update: (current: AgentChatComposerSteerAttemptsByConversation) => AgentChatComposerSteerAttemptsByConversation) => void
  selectedHarnessId: string | null
  nativePermission: CodevalancheNativePermission | null
  readNativePermissionForSubmit?: () => CodevalancheNativePermission | null
  permissionDiscovery: SubmitEntryNativeDiscovery
  captureCurrentModelAuthorityTicket: StudioRunAuthorityFence["captureCurrentModelAuthorityTicket"]
  isModelAuthorityTicketCurrent: StudioRunAuthorityFence["isModelAuthorityTicketCurrent"]
  materializingDraftsRef: { current: AgentChatMaterializingDrafts }
  activeConversationKey: string
  chatInputRef: { current: HTMLTextAreaElement | null }
  chat: StudioChatState
  queueFollowUpForMaterializingConversation: SubmitEntryFollowUpActions["queueFollowUpForMaterializingConversation"]
  isSubmittingRef: { current: AgentChatSubmitSlots }
  annotationChips: Pick<ReturnType<typeof import("./useStudioAnnotationChips").useStudioAnnotationChips>, "chips">
  submitAnnotatedComposerTurn: SubmitEntryPreviewActions["submitAnnotatedComposerTurn"]
  agentChatRunActivity: { isRunning: boolean }
  readLiveRunModelBinding?: (runId: string) => {
    selectedModelId: string
    modelChoice: { harnessId?: string }
  } | undefined
  /** Whether this exact run is held by background work after its answer. */
  readRunHeldAfterAnswer?: (runId: string) => boolean
  dispatch: (action: import("@/app/studio/_state/studioReducer").StudioAction) => void
  patchActiveComposerDraft: SubmitEntryBoxOwner["patchActiveComposerDraft"]
  pendingSteerAttemptRef: { current: Map<string, CodevalancheComposerSteerAttempt> }
  steerRunningAgent: (attempt: CodevalancheComposerSteerAttempt, options?: { resend?: boolean; heldAfterAnswer?: boolean; steerChosenForThisMessage?: boolean }) => Promise<CodevalancheComposerSteerDelivery>
  /** Closes the saved record of a steered message the person deleted. */
  letGoOfSteer?: (attempt: CodevalancheComposerSteerAttempt) => void
  setStudioFeedbackToast: (toast: StudioFeedbackToastState) => void
  followUpCapability: ReturnType<typeof import("../useCodevalancheComposerFollowUpBehavior").useCodevalancheComposerFollowUpBehavior>
  activeStudioRunRegistry: Pick<StudioActiveRunRegistry, "getServerRunId"> & Partial<Pick<StudioActiveRunRegistry, "isActive">>
  desktopAgentProjection: { runId?: string | null; status?: string; nativeRunStatus?: string } | null
  readQueuedPrompts: () => StudioChatRunPromptDraft[]
  queueHandOverChainRef: { current: Map<string, Promise<void>> }
  failedSendRetryMarkersRef: { current: AgentChatFailedSendRetryMarkers }
  resolveChatModelSelectionForSubmit: ReturnType<typeof import("./agentChatModelSelectionActions").createAgentChatModelSelectionResolvers>["resolveChatModelSelectionForSubmit"]
  getActiveComposerDraftWorkspaceRevision: SubmitEntryBoxOwner["getActiveComposerDraftWorkspaceRevision"]
  composerDraftRef: SubmitEntryBoxOwner["composerDraftRef"]
  queueFollowUpPrompt: SubmitEntryFollowUpActions["queueFollowUpPrompt"]
  readUnconfirmedFollowUp: SubmitEntryFollowUpActions["readUnconfirmedFollowUp"]
  primeSubmittedTurnAutoFollow: (source?: "voice") => void
  submitDraftAfterPermission: SubmitEntryAdmission["submitDraftAfterPermission"]
  cancelSubmittedTurnAutoFollow: () => void
  /** The Figma file open beside the conversation, or null (none open, or its chip's × for this message). */
  readFigmaContext?: () => CodevalancheFigmaContext | null
  appendFigmaContext?: typeof appendCodevalancheFigmaContextPrompt
  /** The person's words of a sent message, without the Figma block the agent receives after them. */
  readPersonWords?: (message: string) => string
  /** Stop the live run (Stop pressed with words in the box where they cannot stop-and-redirect). */
  stopAgentRun?: (target?: AgentChatComposerStopTarget) => void
  hasPendingInitialStart?: () => boolean
  /** When the automatic re-check of an unconfirmed steer runs (tests drive it; the app waits). */
  scheduleSteerRecheck?: AgentChatSteerRecheckSchedule
  /**
   * n10-NATIV A1: what the app knows about this conversation's run NOW (not at the render this
   * handler was built in): whether it is live and its id, from this tab's registry or the run's
   * projection (a run another tab or a restart started is known only there).
   */
  readLiveRun?: (purpose?: "submit") => AgentChatComposerRunTarget
  /** How long a Steer message waits for a live run's id before it is queued (tests shorten it). */
  startingRunWaitMs?: number
}
