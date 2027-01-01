import { buildGithubTaskSubmission } from "../githubTaskSubmission.ts"
import type { StudioAction, StudioChatPendingAttachment, StudioChatPromptDraft, StudioChatState } from "@/app/studio/_state/studioReducer"
import type { CodevalancheNativePermission } from "@/lib/ai/codevalancheNativePermission"
import type { CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheChatModelOption } from "@/app/studio/_components/CodevalancheStudioModelPicker"
import { hasCurrentCodevalancheStudioNativePermission } from "../codevalancheStudioComposerSubmitGate.ts"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { STUDIO_CHAT_ATTACHMENT_MAX_COUNT } from "./studioChatAttachmentModel"
import { buildStudioChatPromptDraftId } from "./studioComposerDraftStorage"
import { refuseAgentChatPreviewEvidenceForPermission } from "./agentChatNativePermissionAdmission.ts"
import { submitAgentChatPreviewEvidencePrompt } from "./agentChatPreviewEvidencePrompt"
import { submitAgentChatAnnotatedTurn } from "./agentChatAnnotatedTurn"
import { appendCodevalancheFigmaContextPrompt, type CodevalancheFigmaContext } from "@/lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts"
import { isAgentChatHeldQueuedPrompt } from "./agentChatQueuedPromptOperations"
import { supportsStudioChatAttachmentsModel } from "./studioChatModelRouting"
import { releaseAgentChatSubmittedAttachments, selectAgentChatFollowUpAttachments } from "./agentChatFollowUpAttachments"
import { readAgentChatSteerFilesInFlight } from "./agentChatSteerFiles"
import type { StudioActiveRunRegistry, StudioAgentRunContext, StudioRunAuthorityFence } from "./useStudioRunController"
import type { StudioConversationChatAuthorityTicket } from "./useStudioConversationChatStates"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"

type AnnotationChips = ReturnType<typeof import("./useStudioAnnotationChips").useStudioAnnotationChips>
type QueueAuthority = ReturnType<typeof import("./agentChatQueueAuthorityHook").useAgentChatQueueAuthority>
type AttachmentPorts = ReturnType<typeof import("./useStudioChatAttachments").useStudioChatAttachments>
type DraftPorts = ReturnType<typeof import("./useStudioComposerDraft").useStudioComposerDraft>
type ModelResolvers = ReturnType<typeof import("./agentChatModelSelectionActions").createAgentChatModelSelectionResolvers>
type PermissionPreference = ReturnType<typeof import("./useAgentChatNativePermissionState").useAgentChatNativePermissionPreference>
type NativeDraftSubmissionInput = {
  onAdmittedConversation?: (key: string) => void
  isPermissionPolicyCurrent: () => boolean
  onConversationMaterialized?: import("../codevalancheStudioChatPanelProps").StudioChatSubmissionContext["onConversationMaterialized"]
  draft: StudioChatRunPromptDraft
  submittedModelId?: string
  submittedModel: CodevalancheChatModelOption | null
  modelAuthorityTicket?: StudioConversationChatAuthorityTicket
}
type PreviewInput = {
  conversationId: string
  setError: (message: CodevalancheStudioDisplayMessage | null) => void
  sidePanelOpen?: boolean
  sidePanelExpanded?: boolean
  onRevealChatComposer?: () => void
}
type RunDraftInput = {
  isPermissionPolicyCurrent?: () => boolean
  draft: StudioChatRunPromptDraft
  runContext: StudioAgentRunContext
  submittedModelId?: string
  submittedModel: CodevalancheChatModelOption | null
  modelAuthorityTicket: StudioConversationChatAuthorityTicket
}
type PreviewActionPorts = {
  input: PreviewInput
  chat: Pick<StudioChatState, "pendingChatAttachments" | "attachmentBatchId" | "agentPrompt" | "pendingPrompt">
  /** The conversation's chat as it is NOW (the answer can come after this render). */
  getConversationChatState?: (conversationKey: string) => Pick<StudioChatState, "pendingChatAttachments">
  selectedHarnessId: string | null
  nativePermission: CodevalancheNativePermission | null
  readNativePermissionForSubmit?: () => CodevalancheNativePermission | null
  permissionDiscovery: { isPolicyCurrent: () => boolean }
  nativePermissionAdmission: PermissionPreference["nativePermissionAdmission"]
  captureCurrentModelAuthorityTicket: StudioRunAuthorityFence["captureCurrentModelAuthorityTicket"]
  resolveChatModelSelectionForSubmit: ModelResolvers["resolveChatModelSelectionForSubmit"]
  activeStudioRunRegistry: StudioActiveRunRegistry
  activeConversationKey: string
  agentChatRunActivity: { isRunning: boolean }
  getActiveComposerDraftWorkspaceRevision: DraftPorts["getActiveComposerDraftWorkspaceRevision"]
  uploadTransientChatAttachmentFile: AttachmentPorts["uploadTransientChatAttachmentFile"]
  getActiveRunContext: () => StudioAgentRunContext
  dispatch: (action: StudioAction) => void
  readQueuedPrompts: () => StudioChatRunPromptDraft[]
  queueAuthority: QueueAuthority
  /** The live turn takes the queued message with this id, when it can. */
  sendIntoLiveRun: (promptId: string) => void
  runWithCurrentModelAuthority: StudioRunAuthorityFence["runWithCurrentModelAuthority"]
  runMaterializedChatDraft: (input: RunDraftInput) => boolean
  chatInputRef: { current: HTMLTextAreaElement | null }
  annotationChips: AnnotationChips
  annotatedTurnInFlightRef: { current: Set<string> }
  activeConversationKeyRef: { current: string }
  submitDraftAfterPermission: (input: NativeDraftSubmissionInput) => Promise<boolean>
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
  patchActiveComposerDraft: DraftPorts["patchActiveComposerDraft"]
}

/** Owns preview evidence and annotated-composer handoff through the existing submission door. */
export function createAgentChatPreviewAnnotationActions(ports: PreviewActionPorts) {
  const { input, chat, selectedHarnessId, nativePermission, permissionDiscovery, nativePermissionAdmission,
    captureCurrentModelAuthorityTicket, resolveChatModelSelectionForSubmit, activeStudioRunRegistry, activeConversationKey,
    agentChatRunActivity, getActiveComposerDraftWorkspaceRevision, uploadTransientChatAttachmentFile, getActiveRunContext,
    dispatch, readQueuedPrompts, queueAuthority, sendIntoLiveRun, runWithCurrentModelAuthority, runMaterializedChatDraft, chatInputRef,
    annotationChips, annotatedTurnInFlightRef, activeConversationKeyRef, submitDraftAfterPermission,
    dispatchChatActionForConversation, patchActiveComposerDraft } = ports
  async function handleSubmitPreviewEvidencePrompt(
    prompt: string,
    attachmentFiles: File[] = [],
    composerTurn?: {
      githubTaskContext?: string
      /** The composer's files added for this message (never the running turn's own). */
      carriedAttachments: readonly StudioChatPendingAttachment[]
      /** Starts the draft the way the composer starts its own (New task included); reports whether it started. */
      startDraft: (draft: StudioChatRunPromptDraft, submittedModel: CodevalancheChatModelOption | null) => Promise<boolean>
    },
    pullRequestFix?: { queue: boolean },
  ) {
    const sendPermission = structuredClone(ports.readNativePermissionForSubmit ? ports.readNativePermissionForSubmit() : nativePermission)
    const modelAuthorityTicket = captureCurrentModelAuthorityTicket()
    if (!modelAuthorityTicket) return false
    // Lot C — C4: a Browser panel send is a new turn, admitted like the composer's own
    // (`handleRunAgentLoop`): no current permission profile, no turn; the panel keeps its capture.
    const isPermissionPolicyCurrent = () => hasCurrentCodevalancheStudioNativePermission({
      harnessId: selectedHarnessId, permission: sendPermission, policyReady: permissionDiscovery.isPolicyCurrent(),
    })
    if (!composerTurn && !isPermissionPolicyCurrent()) {
      return refuseAgentChatPreviewEvidenceForPermission({
        state: nativePermissionAdmission.read() === "checking" ? "checking" : "unavailable", setError: input.setError,
      })
    }
    // ONE resolution of the conversation's binding — account × model × agent —
    // taken here, before the draft exists, from the same resolver the composer
    // submits with. It used to be resolved INSIDE `runDraft`, after the draft
    // had already been built with a model id and nothing else: the run request
    // carries `modelChoice` from the DRAFT, so the annotation's POST arrived
    // with a provider id alone and the server refused it — "The run has no
    // complete account, model, and harness binding." (H100, 0.2.7778).
    const annotationModelSelection = resolveChatModelSelectionForSubmit()
    const annotationModelChoice = annotationModelSelection.selectedChatModel?.modelChoice
      ?? annotationModelSelection.selectedModelChoice
    // The typed submission decides the boolean every preview composer already
    // reads: `true` now means a turn was ADMITTED — started, or queued — and
    // never "the helper reached the end of its body" (Lot D6, 18.8).
    const submission = await submitAgentChatPreviewEvidencePrompt({
      prompt,
      attachmentFiles,
      // The composer's own files travel in the same turn as its chips.
      ...(composerTurn
        ? {
          carriedAttachments: composerTurn.carriedAttachments,
          attachmentBatchId: chat.attachmentBatchId,
        }
        : {}),
      hasBlockingActiveRun: !activeStudioRunRegistry.isActive(activeConversationKey) &&
        activeStudioRunRegistry.hasBlocking({
          conversationKey: activeConversationKey,
          kind: "read_only_workspace",
        }),
      conversationId: input.conversationId,
      isRunningAgent: agentChatRunActivity.isRunning || pullRequestFix?.queue === true,
      selectedChatModelId: annotationModelSelection.chat.selectedChatModelId,
      selectedChatModelIntelligence: annotationModelSelection.selectedChatModelIntelligence,
      selectedModelChoice: annotationModelChoice,
      nativePermission: sendPermission,
      requestedMode: "write",
      workspaceRevision: getActiveComposerDraftWorkspaceRevision(),
      supportsAttachmentsModel: (modelId) => supportsStudioChatAttachmentsModel(modelId, {
        desktopModeEnabled: readCodevalancheDesktopModeFromGlobal().enabled,
      }),
      buildDraftId: buildStudioChatPromptDraftId,
      now: () => new Date().toISOString(),
      uploadTransientChatAttachmentFile,
      getActiveRunContext,
      setError: input.setError,
      dispatch,
      readQueuedPrompts,
      // Lot E — E2 (B2): an annotation sent while a run is going joins the
      // durable queue through the composer's own door, never a local-only row.
      enqueueQueuedPrompt: (draft) => {
        // It keeps its place: only with nothing waiting before it does it go to the agent now.
        if (!pullRequestFix && readQueuedPrompts().every(isAgentChatHeldQueuedPrompt)) sendIntoLiveRun(draft.id)
        return queueAuthority.enqueue({ ...draft, body: buildGithubTaskSubmission(draft.body, composerTurn?.githubTaskContext).body }, "back")
      },
      // An annotation is a new turn, so it goes through route selection like
      // every other new turn. Calling the model loop directly stranded Full
      // Access annotations on the web route, where the attachment gate
      // correctly refuses a Claude subscription model.
      runDraft: async (draft, runContext) => {
        if (composerTurn) {
          return { started: await composerTurn.startDraft(draft, annotationModelSelection.selectedChatModel) }
        }
        const authorityStart = runWithCurrentModelAuthority(modelAuthorityTicket, () => runMaterializedChatDraft({
          isPermissionPolicyCurrent,
          draft,
          // Even identical text in the box belongs to a different send, including on refusal.
          runContext: pullRequestFix ? { ...runContext, preservedDraftConversationId: runContext.conversationId } : runContext,
          submittedModelId: draft.modelId,
          submittedModel: annotationModelSelection.selectedChatModel,
          modelAuthorityTicket,
        }))
        // REPORT the admission (Lot D6, 18.8). `started` alone is only the
        // authority's verdict; the draft itself still refuses a blocked route
        // or a conflicting active run, and that refusal is `value === false`.
        const started = authorityStart.started && authorityStart.value === true
        if (!started) {
          for (const attachment of draft.attachments) {
            if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl)
          }
        }
        return { started }
      },
    })
    // The typed verdict, not a boolean: the Browser panel shows the refusal's
    // reason in its own notice, because the chat column that also shows it is
    // hidden while the side panel is expanded (D3).
    return submission
  }
  /**
   * A new annotation chip, or a refused pick: the composer comes on screen -
   * out of the side panel's full-width mode - and takes the keyboard, so the
   * person can type what they want done with the elements.
   */
  function revealComposerForAnnotationChips() {
    if (input.sidePanelOpen === true && input.sidePanelExpanded === true) input.onRevealChatComposer?.()
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => chatInputRef.current?.focus()))
  }
  /**
   * Send, with annotation chips in the composer: ONE turn with the message and
   * every chip (agentChatAnnotatedTurn.ts), started the way the composer
   * starts its own turns. The chips and the words leave the composer only
   * once the turn was admitted; a refusal keeps both and says why.
   */
  async function submitAnnotatedComposerTurn(turnInput: {
    executionContext?: StudioChatPromptDraft["executionContext"]
    message: string
    githubTaskContext?: string
    /** The Figma file open beside the conversation (its composer chip); it rides after the words. */
    figmaContext?: CodevalancheFigmaContext | null
    modelAuthorityTicket: StudioConversationChatAuthorityTicket
    isPermissionPolicyCurrent: () => boolean
    onConversationMaterialized?: NativeDraftSubmissionInput["onConversationMaterialized"]
  }): Promise<"accepted" | "busy" | "refused"> {
    const conversationKey = activeConversationKey
    if (annotatedTurnInFlightRef.current.has(conversationKey)) return "busy"
    annotatedTurnInFlightRef.current.add(conversationKey)
    try {
      // The files the person added for THIS message, while a run is going too:
      // the running turn's own files and those riding a steer still waiting for
      // its answer are not its (the composer's follow-up rule). RETIRED HERE:
      // handing over the whole composer list, which the helper then dropped
      // whole during a run -- the screenshots stayed behind (12 Nov 2026).
      const steeringFiles = readAgentChatSteerFilesInFlight(conversationKey)
      const carriedAttachments = selectAgentChatFollowUpAttachments({
        isRunning: agentChatRunActivity.isRunning, pendingChatAttachments: chat.pendingChatAttachments, runningPrompt: chat.pendingPrompt,
      }).filter((attachment) => !steeringFiles.has(attachment.localId))
      let sentKey = conversationKey
      const outcome = await submitAgentChatAnnotatedTurn({
        message: appendCodevalancheFigmaContextPrompt(turnInput.message, turnInput.figmaContext ?? null),
        chips: annotationChips.read(conversationKey),
        includeAskedPictures: annotationChips.readIncludePictures(conversationKey),
        maxPictures: STUDIO_CHAT_ATTACHMENT_MAX_COUNT - carriedAttachments.length,
        setError: input.setError,
        submit: (turn) => handleSubmitPreviewEvidencePrompt(turn.prompt, turn.files, {
          carriedAttachments,
          githubTaskContext: turnInput.githubTaskContext,
          startDraft: (draft, submittedModel) => submitDraftAfterPermission({
            isPermissionPolicyCurrent: turnInput.isPermissionPolicyCurrent,
            onAdmittedConversation: (key) => { sentKey = key },
            onConversationMaterialized: turnInput.onConversationMaterialized,
            draft: { ...draft, body: buildGithubTaskSubmission(draft.body, turnInput.githubTaskContext).body, ...(turnInput.executionContext ? { executionContext: structuredClone(turnInput.executionContext) } : {}) },
            submittedModelId: draft.modelId,
            submittedModel,
            modelAuthorityTicket: turnInput.modelAuthorityTicket,
          }),
        }),
      })
      if (outcome.kind !== "sent") return "refused"
      annotationChips.clear(conversationKey, outcome.chipIds, outcome.submission.accepted ? outcome.submission.turnId : undefined, sentKey)
      // Queued with the turn, the files are that row's now: they leave the
      // composer (and its saved draft), as a queued follow-up's do. A started
      // turn's files are released when it settles, like any composer run.
      if (outcome.submission.accepted && outcome.submission.admitted === "queued" && carriedAttachments.length > 0) {
        dispatchChatActionForConversation(conversationKey, {
          type: "chat/removePendingAttachments", localIds: carriedAttachments.map((attachment) => attachment.localId),
        })
        if (activeConversationKeyRef.current === conversationKey) {
          const current = ports.getConversationChatState?.(conversationKey).pendingChatAttachments ?? chat.pendingChatAttachments
          const released = releaseAgentChatSubmittedAttachments(current, carriedAttachments)
          if (released) patchActiveComposerDraft({ attachments: released })
        }
      }
      // The words went with the turn: the box empties, unless the person has
      // typed on since, or is looking at another conversation now.
      if (
        activeConversationKeyRef.current === conversationKey &&
        (chatInputRef.current?.value ?? chat.agentPrompt).trim() === turnInput.message.trim()
      ) {
        if (chatInputRef.current) chatInputRef.current.value = ""
        dispatchChatActionForConversation(conversationKey, { type: "chat/setPrompt", prompt: "" })
        patchActiveComposerDraft({ body: "", pendingAdmissionKey: undefined })
      }
      return "accepted"
    } finally {
      annotatedTurnInFlightRef.current.delete(conversationKey)
    }
  }
  return { handleSubmitPreviewEvidencePrompt, revealComposerForAnnotationChips, submitAnnotatedComposerTurn }
}
