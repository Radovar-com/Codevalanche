"use client"
import { ConversationBackdrop } from "./CodevalancheStudioVisualPicker"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { CodevalancheRecipeEditor, CodevalancheRecipePinProvider, CodevalancheUseRecipeDialog } from "./CodevalancheRecipes"
import { useCodevalancheRecipes } from "./useCodevalancheRecipes"
import { checkRecipePin, isRecipeDraftCurrent, loadRecipes, RecipeError, RECIPE_LIMIT, type Recipe } from "@/lib/recipes/codevalancheRecipes"
import { useConnectedServiceConversation } from "./useConnectedServiceConversation"
import { ConnectedServiceConversation } from "./ConnectedServiceConversation"
import { connectedServiceCommands } from "./codevalancheConnectedServiceCommands"
import { CodevalancheQuotaRecoveryRow } from "./CodevalancheQuotaRecoveryRow"
import { CodevalanchePlanReadyRow } from "./CodevalanchePlanReadyRow"
import { buildCodevalancheStudioPlanImplementationMessage, resolveCodevalancheStudioPlanImplementationOffer } from "./codevalancheStudioPlanImplementation.ts"
import { buildCodevalancheStudioPlanImplementationEntries } from "./codevalancheConversationAdvisory"
import { mayCodevalancheVoiceModeReplaceComposer, type CodevalancheVoiceModeComposerDraft } from "./codevalancheVoiceModeComposerDraft"
import { canQueueAgentChatFollowUp } from "./containers/agentChatComposerAdmission"
import { projectCodevalancheStudioComposerQuoteSources } from "./codevalancheStudioComposerQuoteSources"
import { useCodevalancheStudioCompaction } from "./useCodevalancheStudioCompaction"
import { resolveCodevalancheRetainedContextOccupancy } from "./contextWindowUsage"
import { useCodevalancheStudioVoiceReply } from "./useCodevalancheStudioVoiceReply"
import { normalizeConversationSearchNeedle } from "../../../lib/codevalanche/workspace/workspaceConversationSearchText.ts"

import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { describeCodevalancheStudioProjectSwitch } from "@/app/studio/_components/codevalancheStudioProjectSwitchStatus" // Lot G — G1 (UI-14)
import { CodevalancheStudioChatTranscriptView } from "./CodevalancheStudioChatTranscriptView"
import { CodevalancheStudioChatComposerView } from "./CodevalancheStudioChatComposerView"
import { CodevalancheStudioProjectsAgentLinks } from "./CodevalancheStudioProjectsAgentLinks.tsx"
import { CodevalancheStudioContinueLocalOffer } from "./CodevalancheStudioContinueLocalOffer" // W7-CONT-LOCAL
import { CodevalancheStudioContinueAlternateModelOffer } from "./CodevalancheStudioContinueAlternateModelOffer"
import {
  executeCodevalancheStudioPlanImplementation,
  resolveCodevalancheStudioRecipeContext,
  useCodevalancheStudioBoundSlashTrigger,
  useCodevalancheStudioComposerBootMilestones,
  useCodevalancheStudioComposerHeldSend,
} from "./useCodevalancheStudioComposerBootMilestones"
import { createCodevalancheStudioComposerReferenceActions } from "./codevalancheStudioComposerReferenceActions"
import { useCodevalancheComposerVoiceSubmit } from "./useCodevalancheComposerVoiceSubmit"
import { useCodevalancheStudioComposerEditorLayout } from "./useCodevalancheStudioComposerEditorLayout"
import { useCodevalancheStudioComposerSubmitActions } from "./useCodevalancheStudioComposerSubmitActions"
import { CODEVALANCHE_COMMAND_UI_TARGETS, CODEVALANCHE_LOCAL_COMMANDS } from "@/lib/desktop/codevalancheDesktopHarnessCommandsClient"
import { useCodevalancheStudioSlashCatalog } from "./useCodevalancheStudioSlashCatalog"
import { useCodevalancheComposerProjectContext } from "./useCodevalancheComposerProjectContext"
import { useCodevalancheStudioArchivedProjects } from "./project-settings/useCodevalancheStudioArchivedProjects.ts"
import { useCodevalancheChatAttachmentPreviewState } from "./useCodevalancheChatAttachmentPreview"

import { useRouter } from "next/navigation"
import { useEffect, useMemo, useRef, useState } from "react"
import type { FormEvent } from "react"
import { isAgentRunRepresentedInConversation } from "@/app/studio/_components/chatTimelineModel"
import { canSubmitCodevalancheStudioComposerPrompt, explainCodevalancheStudioComposerSubmitBlock } from "@/app/studio/_components/codevalancheStudioComposerSubmitGate"
import {
  type StudioComposerReferenceTrigger,
} from "@/app/studio/_components/codevalancheStudioComposerTriggerModel"
import {
  formatStudioComposerReferenceRefusalNotice,
  parseStudioComposerReference,
} from "@/app/studio/_components/codevalancheStudioComposerReferenceModel"
import { revalidateStudioComposerQuoteReferences } from "@/app/studio/_components/codevalancheStudioComposerQuoteModel"
import {
  getChatModelAvailableIntelligence,
  toCodevalancheChatModelPolicyOption,
} from "@/app/studio/_components/codevalancheChatModelPolicy"
import { resolveCodevalancheComposerFastModeForModel } from "@/app/studio/_components/codevalancheComposerFastModeBinding"
import {
  recomputeCodevalancheComposerEffortContract,
} from "@/lib/ai/codevalancheComposerFastModeCapability"
import { getCodevalancheStudioShownModelBrandDriverId } from "@/app/studio/_components/codevalancheStudioModelPickerGroups"
import { splitCodevalancheTranscriptTurns } from "@/app/studio/_components/transcript/visibleWindow.ts"
import { useCodevalancheTranscriptWindow } from "@/app/studio/_components/transcript/useCodevalancheTranscriptWindow.ts"
import { deriveTranscriptRows, planTranscriptForkPresentation } from "@/app/studio/_components/transcript/timelineRowModel"
import { codevalancheDensityScale } from "@/lib/ui/codevalanche-appearance-density.ts"
import { useCodevalancheAppearance } from "@/lib/ui/codevalancheAppearanceRuntime.ts"
import { useCodevalancheKeymap } from "@/lib/ui/codevalancheKeymapRuntime.ts"
import { isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import {
  readCodevalancheStudioSidebarOrganizerState,
  resolveTasksHomeWorkspace,
} from "@/app/studio/_components/codevalancheStudioSidebarOrganizerModel"
import {
  appendCodevalancheRecipeCommands,
  appendCodevalancheNewRecipeCommand,
  replaceCodevalancheStudioSlashCommandToken,
  detectCodevalancheStudioSlashCommandTrigger,
  filterCodevalancheStudioSlashCommands,
  normalizeCodevalancheStudioHarnessSlashCommands,
  resolveCodevalancheStudioSlashCommandAffordance,
  type CodevalancheStudioHarnessSlashCommand,
  type CodevalancheStudioSlashCommandTrigger,
} from "./codevalancheStudioSlashCommands"

import { CODEVALANCHE_STUDIO_SLASH_COMMAND_MENU_ID } from "./codevalancheStudioChatPanelShared"
import { useCodevalancheStudioHarnessUiCommands } from "./useCodevalancheStudioHarnessUiCommands"
import { resolveCodevalancheStudioModelSelection } from "@/app/studio/_components/codevalancheStudioResolvedModelSelection"
import { isAgentChatSelectedRunChoiceAvailable } from "./containers/agentChatNativeDefaultSelection.ts"
import { resolveCodevalancheStudioPanelComposerModelState, resolveCodevalancheStudioPanelNoModelNotice } from "./codevalancheStudioComposerNoModelNotice"
import { usePublishCodevalancheStudioNoAi } from "./codevalancheStudioNoAiSignal"
import {
  CODEVALANCHE_STUDIO_COMPOSER_REFERENCE_DELIVERY_REFUSAL,
  harnessDeclaresNativeComposerReferenceDelivery,
} from "@/app/studio/_components/codevalancheStudioComposerReferenceDelivery"
import {
  codevalancheProjectNameFromPath,
} from "./codevalancheStudioProjectPickerModel"
import type { CodevalancheVoiceFinishOutcome } from "./codevalancheComposerVoiceModel"
import { useCodevalancheComposerVoiceDictation } from "./useCodevalancheComposerVoiceDictation"
import { useCodevalancheStudioComposerFooterLayout } from "./useCodevalancheStudioComposerFooterLayout"
import { buildCodevalancheStudioComposerBannerStack } from "./codevalancheStudioComposerBannerStackModel"
import { buildCodevalancheStudioComposerFollowUpNotice } from "./codevalancheStudioComposerFollowUpNoticeModel"
import { buildCodevalancheStudioRunPlanHud } from "./codevalancheStudioRunPlanHudModel"
import { selectShownCodevalancheConversationTasks } from "@/lib/agent/codevalancheConversationTasks.ts"
import {
  isVisibleChatConversationEntry,
  isVisibleStudioChatLocalEntry,
  resolveCodevalancheStudioComposerAttachmentAffordance,
} from "./codevalancheStudioChatPanelModel"
import { supportsStudioChatAttachmentsModel } from "./containers/studioChatModelRouting.ts"
import {
  isCodevalancheStudioPendingPromptRepresented,
  buildCodevalancheStudioPendingPromptEntry,
  projectCodevalancheStudioConversationReadModel,
} from "./containers/codevalancheStudioConversationProjection"
import { isCodevalancheStudioEarlierSteerSegment } from "./containers/codevalancheStudioSteerSegments"
export type { CodevalancheStudioChatModelNotice } from "./codevalancheStudioChatPanelShared"
export type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
// Pure predicate, imported statically on purpose: the ledger COMPONENT stays
// behind `dynamic()` below, and deciding whether to mount it must not be the
// thing that pulls it into this bundle.
import { hasCodevalancheStudioAgentActivityToShow } from "./codevalancheStudioAgentActivityVisibility"
import { hasCodevalancheTerminalVerdictInTranscript } from "./codevalancheResponseTimelineModel"
import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"

function isSamePendingPromptModelChoice(
  a: CodevalancheStudioChatPanelProps["selectedChatRunModelChoice"],
  b: CodevalancheStudioChatPanelProps["selectedChatRunModelChoice"],
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const keysA = Object.keys(a) as Array<keyof typeof a>
  const keysB = Object.keys(b) as Array<keyof typeof b>
  if (keysA.length !== keysB.length) return false
  return keysA.every((key) => Object.is(a[key], b[key]))
}

function isSamePendingPromptEntry(
  a: ReturnType<typeof buildCodevalancheStudioPendingPromptEntry>,
  b: ReturnType<typeof buildCodevalancheStudioPendingPromptEntry>,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.id === b.id
    && a.role === b.role
    && a.title === b.title
    && a.body === b.body
    && a.createdAt === b.createdAt
    && a.runId === b.runId
    && a.modelId === b.modelId
    && isSamePendingPromptModelChoice(
      "modelChoice" in a ? a.modelChoice : undefined,
      "modelChoice" in b ? b.modelChoice : undefined,
    )
}

function useChatTranscriptProjection(
  input: CodevalancheStudioChatPanelProps,
  visibleLocalEntryCandidates: CodevalancheStudioChatPanelProps["localEntries"],
  pendingPromptEntry: ReturnType<typeof buildCodevalancheStudioPendingPromptEntry>,
  chatTranscriptSurfaceId: string,
) {
  const serverEntries = input.conversation?.entries
  return useMemo(() => {
    const readModel = projectCodevalancheStudioConversationReadModel({
      serverEntries: serverEntries || [],
      localEntries: visibleLocalEntryCandidates,
      isServerChatTurn: isVisibleChatConversationEntry,
      pendingPromptEntry,
    })
    const turns = readModel.turns
    const entries = turns.flatMap((turn) =>
      turn.serverEntry && !isCodevalancheStudioEarlierSteerSegment(turn) ? [turn.serverEntry] : [],
    )
    const local = turns.flatMap((turn) =>
      turn.source === "optimistic" && turn.localEntry && !isCodevalancheStudioEarlierSteerSegment(turn) ? [turn.localEntry] : [],
    )
    const originPresentation = planTranscriptForkPresentation(
      deriveTranscriptRows(
        entries.map((entry) => ({
          id: entry.id,
          kind: "message" as const,
          origin: entry.origin,
        })),
        {
          currentTaskId: input.conversationId,
          surfaceId: chatTranscriptSurfaceId,
        },
      ),
      input.conversationId,
    )
    const quoteSources = projectCodevalancheStudioComposerQuoteSources(turns)
    return {
      visibleConversationTurns: turns,
      conversationEntries: entries,
      visibleLocalEntries: local,
      transcriptOriginPresentation: originPresentation,
      composerQuoteSources: quoteSources,
    }
  }, [serverEntries, visibleLocalEntryCandidates, pendingPromptEntry, input.conversationId, chatTranscriptSurfaceId])
}

export function CodevalancheStudioChatPanel(input: CodevalancheStudioChatPanelProps) {
  const recipes = useCodevalancheRecipes()
  const [recipeUse, setRecipeUse] = useState<{recipe:Recipe;prompt:string;binding:string}|null>(null)
  const [recipeDraft, setRecipeDraft] = useState<Recipe|null>(null)
  const router = useRouter()
  // The transcript's run-status sentences are PERSISTED English bytes (see
  // lib/localization/codevalancheRunStatusCopy.ts). The reader's language wins
  // at the render, which is the only place it can win without rewriting a
  // record other readers share.
  const { translator: studioTranslator } = useCodevalancheStudioLocalization()
  const { state: appearanceState } = useCodevalancheAppearance()
  const composerKeymap = useCodevalancheKeymap()
  const composerDensityScale = codevalancheDensityScale(appearanceState.uiDensity)
  const { composerFormRef, composerFooterLayout } = useCodevalancheStudioComposerFooterLayout()
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const folderInputRef = useRef<HTMLInputElement | null>(null)
  // Dictation availability is the SERVER's answer, resolved once per mount:
  // which credential exists on this machine decides both whether the microphone
  // renders and which engine will transcribe. See the hook for why the
  // composer must not infer that for itself.
  const voiceDictation = useCodevalancheComposerVoiceDictation(input.selectedChatModelId, input.selectedWorkspace?.name,
    input.workspaceTree, input.composerDraftStorageSubject, input.selectedWorkspace?.id)
  // Holds the recorder's finisher while a recording is live, so pressing SEND
  // mid-recording stops, transcribes and appends BEFORE the prompt is
  // submitted. Without it the submit would send a draft missing everything the
  // user just said.
  const voiceFinishRef = useRef<(() => Promise<CodevalancheVoiceFinishOutcome>) | null>(null)
  const slashCommandMenuRef = useRef<HTMLDivElement | null>(null)
  const [isDraggingFiles, setIsDraggingFiles] = useState(false)
  /** Gives the measured voice strip a full row instead of a shrink-to-fit slot. */
  const [isVoiceRecording, setIsVoiceRecording] = useState(false)
  const commandChoice = input.selectedChatRunModelChoice ?? input.selectedChatModel?.modelChoice
  const commandDriverId = commandChoice?.driverId ?? null
  const commandHarnessId = commandChoice?.harnessId ?? null
  const commandConnectionId = commandChoice?.harnessConnectionId ?? commandChoice?.connectionId ?? null
  const commandModelConnectionId = commandChoice?.connectionId ?? null
  const commandWorkspaceRoot = input.selectedWorkspace?.rootDir ?? null
  const connectedServices = useConnectedServiceConversation(input.selectedWorkspace?.id ?? null, input.conversationId, Boolean(input.isRunningAgent))
  const commandAccountRef = input.providerConnections?.find((connection) => connection.connectionId === commandConnectionId)?.accountRef ?? undefined
  const commandHarnessVersion = commandHarnessId ? input.chatModelHarnessAvailability?.get(commandHarnessId)?.detectedVersion ?? null : null
  const commandBinding = JSON.stringify([input.selectedWorkspace?.id, input.conversationId, input.composerExecutionContext, commandWorkspaceRoot, commandDriverId, commandHarnessId, commandConnectionId, commandModelConnectionId, commandAccountRef, commandHarnessVersion])
  const currentCommandBindingRef = useRef(commandBinding)
  currentCommandBindingRef.current = commandBinding
  const slashCatalogRequest = commandWorkspaceRoot && commandDriverId && commandHarnessId && commandConnectionId
    ? { workspaceRoot: commandWorkspaceRoot, driverId: commandDriverId, harnessId: commandHarnessId, connectionId: commandConnectionId,
      modelConnectionId: commandModelConnectionId, nativeAccountRef: commandAccountRef, harnessVersion: commandHarnessVersion } : null
  // One owner for the slash catalog (QSV-03a): the menu, a typed command and the compact control read through it.
  const slashCatalog = useCodevalancheStudioSlashCatalog({ binding: commandBinding, currentBindingRef: currentCommandBindingRef, request: slashCatalogRequest })
  const harnessCommandCatalog = slashCatalog.entry
  const { compaction, prepareBoundHarnessInvocation } = useCodevalancheStudioCompaction({
    input, recording: isVoiceRecording, binding: commandBinding, currentBindingRef: currentCommandBindingRef, catalog: harnessCommandCatalog,
    ensureCatalog: slashCatalog.ensureCatalog, refreshCatalogAfterSourceChange: slashCatalog.refreshAfterSourceChange,
    requestCatalog: slashCatalog.requestCatalog, request: slashCatalogRequest,
  })
  const {
    slashCommandTrigger, setBoundSlashCommandTrigger,
    slashCommandActiveIndex, setSlashCommandActiveIndex, commandMenuRequested,
  } = useCodevalancheStudioBoundSlashTrigger<CodevalancheStudioSlashCommandTrigger>({
    commandBinding, currentCommandBindingRef, isRunningAgent: input.isRunningAgent, commandHarnessId,
    requestCatalog: slashCatalog.requestCatalog, expireCatalog: slashCatalog.expireCatalog,
  })
  // Composer references are held as canonical SPELLINGS, not parsed objects:
  // that is what survives a durable draft, and it is what the submit path
  // refuses on when a spelling cannot be read. They live in the CONTAINER, not
  // here: panel-local state never reached the draft and never cleared, so a
  // quote taken in one conversation rode along into the next message.
  const composerReferences = input.composerReferences
  function setComposerReferences(
    update: (current: readonly string[]) => readonly string[],
  ) {
    input.onChangeComposerReferences(update(input.composerReferences))
  }
  /**
   * This panel is ONE rendered transcript instance. The id is passed down so
   * two panes on the same thread cannot emit the same DOM anchor ids.
   */
  const chatTranscriptSurfaceId = `chat-panel-${input.conversationId}`
  // Only the reference sigils get a pick menu here; "/" already has its own.
  const [composerTriggerMenu, setComposerTriggerMenu] = useState<StudioComposerReferenceTrigger | null>(null)
  /**
   * The token key the user explicitly dismissed. Without it, Escape would be
   * undone by the very next keystroke, because the caret is still inside the
   * token the open rule reads.
   */
  const dismissedComposerTriggerTokenRef = useRef<string | null>(null)
  const [projectPickerOpen, setProjectPickerOpen] = useState(false)
  const [projectPickerQuery, setProjectPickerQuery] = useState("")
  const attachmentPreviewState = useCodevalancheChatAttachmentPreviewState()
  const { previewAttachment, attachmentPreviewZoom, openAttachmentPreview, closeAttachmentPreview, adjustAttachmentPreviewZoom } = attachmentPreviewState
  const projectContextOwner = useCodevalancheComposerProjectContext(input, router)
  const {
    isCreatingContextWorkspace, setIsCreatingContextWorkspace,
    pendingFolderPath, setPendingFolderPath,
    setContextWorkspaceError,
    projectSwitch, setProjectSwitch,
    handleAdoptFolder, handleCreateContextWorkspace, selectDraftConversationWorkspace,
  } = projectContextOwner
  // The sidebar organizer remembers which workspace homes individual tasks;
  // hydrated after mount because localStorage does not exist during SSR.
  const [rememberedTasksHomeWorkspaceId, setRememberedTasksHomeWorkspaceId] = useState<string | null>(null)
  useEffect(() => {
    setRememberedTasksHomeWorkspaceId(
      readCodevalancheStudioSidebarOrganizerState(window.localStorage).tasksHomeWorkspaceId,
    )
  }, [])
  // The attach affordance answers from the SAME helper the submit gate uses
  // (agentChatSubmitDraftPlan.ts), so the offer and the refusal cannot disagree.
  const composerAttachmentAffordance = resolveCodevalancheStudioComposerAttachmentAffordance({
    hasSelectedWorkspace: Boolean(input.selectedWorkspace),
    hasSelectedModel: Boolean(input.selectedChatRunModelChoice || input.selectedChatModel?.id || input.selectedChatModelId),
    modelSupportsAttachments: input.selectedChatModelId !== undefined && supportsStudioChatAttachmentsModel(input.selectedChatModelId, {
      desktopModeEnabled: input.desktopModeEnabled,
    }),
  })
  const attachmentPreviewZoomPercent = Math.round(attachmentPreviewZoom * 100)
  const visibleLocalEntryCandidates = useMemo(
    () => input.localEntries.filter(isVisibleStudioChatLocalEntry),
    [input.localEntries],
  )
  const youLabel = studioT("studio.core.you")
  const pendingPromptEntryRef = useRef<ReturnType<typeof buildCodevalancheStudioPendingPromptEntry>>(undefined)
  const pendingPromptEntry = useMemo(() => {
    const next = buildCodevalancheStudioPendingPromptEntry(input, visibleLocalEntryCandidates, youLabel)
    if (isSamePendingPromptEntry(pendingPromptEntryRef.current, next)) {
      return pendingPromptEntryRef.current
    }
    pendingPromptEntryRef.current = next
    return next
  }, [
    input.isRunningAgent,
    input.pendingPrompt,
    input.pendingPromptCreatedAt,
    input.pendingPromptAttachments,
    input.desktopAgentProjection?.runId,
    input.desktopAgentProjection?.status,
    input.desktopAgentProjection?.nativeRunStatus,
    input.desktopAgentProjection?.modelChoice,
    input.selectedChatModel?.id,
    visibleLocalEntryCandidates,
    youLabel,
  ])
  const {
    visibleConversationTurns,
    conversationEntries,
    visibleLocalEntries,
    transcriptOriginPresentation,
    composerQuoteSources,
  } = useChatTranscriptProjection(input, visibleLocalEntryCandidates, pendingPromptEntry, chatTranscriptSurfaceId)
  const transcriptOriginLabelByEntryId = transcriptOriginPresentation.labels
  const voiceModeReplyRef = useCodevalancheStudioVoiceReply(visibleConversationTurns)

  /**
   * Sending what the user just said. The draft goes through the SAME textarea
   * and the SAME form the keyboard uses, so a spoken message takes every path
   * a typed one does - attachments, references, the fast-mode parameter. The
   * submit waits a frame because setting `.value` fires no input event, and
   * submitting before React has the new draft sends the previous one.
   */
  const voiceModeOwnerId = `${input.selectedWorkspace?.id ?? ""}:${input.conversationId}`
  const dictationOwnerId = input.dictationOwnerId ?? voiceModeOwnerId
  const dictationOwnerRef = useRef({ id: dictationOwnerId })
  if (dictationOwnerRef.current.id !== dictationOwnerId) dictationOwnerRef.current = { id: dictationOwnerId }
  const voiceModeOwnerRef = useRef({ id: voiceModeOwnerId })
  const voiceDraftRef = useRef<CodevalancheVoiceModeComposerDraft | null>(null)
  if (voiceModeOwnerRef.current.id !== voiceModeOwnerId) voiceModeOwnerRef.current = { id: voiceModeOwnerId }
  async function sendVoiceModeUtterance(text: string, context?: import("./useCodevalancheVoiceMode").CodevalancheVoiceModeSendContext): Promise<"accepted" | "busy" | "refused"> {
    const body = text.trim()
    if (!body || voiceModeOwnerRef.current.id !== voiceModeOwnerId) return "refused"
    const owner = voiceModeOwnerRef.current
    const form = composerFormRef.current
    const textarea = input.chatInputRef?.current
    if (!form?.isConnected || input.isSubmittingPrompt || pendingFolderPath || voiceFinishRef.current) return "busy"
    const currentBody = textarea?.value ?? input.agentPrompt
    if (!mayCodevalancheVoiceModeReplaceComposer(currentBody, owner, voiceDraftRef.current)) return "busy"
    voiceDraftRef.current = { owner, body }
    if (textarea) textarea.value = body
    input.onChangeAgentPrompt(body)
    await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()))
    if (voiceModeOwnerRef.current !== owner || composerFormRef.current !== form || !form?.isConnected) return "refused"
    if ((input.chatInputRef.current?.value ?? body) !== body) return "busy"
    const outcome = await input.onRunAgentLoop({ preventDefault() {} } as FormEvent<HTMLFormElement>, buildFastModeSubmission(), context ? {
      voice: true, capturedAt: context.capturedAt, onRouted: context.onRouted, playbackPlace: context.playbackPlace,
      onConversationMaterialized: handoff => {
        if (voiceModeOwnerRef.current !== owner || handoff.workspaceId !== input.selectedWorkspace?.id || handoff.fromConversationId !== input.conversationId) return
        context.acknowledgeOwnAdmission({ sourceSessionId: context.sourceSessionId, submissionToken: context.submissionToken,
          fromOwnerId: voiceModeOwnerId, toOwnerId: `${handoff.workspaceId}:${handoff.toConversationId}` })
      },
    } : undefined)
    return outcome ?? "accepted"
  }

  const composerReferenceEntries = composerReferences.map((spelling) => {
    const parsed = parseStudioComposerReference(spelling)
    if (!parsed.ok) return { spelling, reference: null, stale: false }
    const revalidated = revalidateStudioComposerQuoteReferences([parsed.reference], composerQuoteSources)
    return { spelling, reference: parsed.reference, stale: revalidated.stale.length > 0 }
  })
  const composerReferenceRefusals = composerReferences.flatMap((spelling) => {
    const parsed = parseStudioComposerReference(spelling)
    return parsed.ok ? [] : [parsed.refusal]
  })
  const staleComposerReferenceCount = composerReferenceEntries.filter((entry) => entry.stale).length
  // BEFORE Send, not after it (audit #14). No harness declares native delivery
  // of a Codevalanche-authored composer reference, so every `@` chip was
  // accepted into the draft, survived every UI gate, and was handed back once
  // the user had pressed the button. The run route keeps its own copy of this
  // gate; this one keeps the draft from ever being bounced.
  // Audit UI-01: while no harness declares delivery, the @ and # entries and
  // triggers stay closed and a quote goes into the draft as text, so no chip
  // can disable Send.
  const composerReferencesDeliverable = harnessDeclaresNativeComposerReferenceDelivery(
    input.selectedChatModel?.modelChoice?.harnessId ?? null,
  )
  const composerReferenceDeliveryRefusal = composerReferences.length > 0 && !composerReferencesDeliverable
    ? CODEVALANCHE_STUDIO_COMPOSER_REFERENCE_DELIVERY_REFUSAL
    : null
  const composerReferenceBlockingNotice = composerReferenceRefusals.length > 0
    ? formatStudioComposerReferenceRefusalNotice(composerReferenceRefusals)
    : composerReferenceDeliveryRefusal
      ?? (staleComposerReferenceCount > 0
        ? studioT("studio.composer.staleReferences", { count: staleComposerReferenceCount })
        : null)
  // Once the verdict of a failed or cancelled run is in the transcript, the
  // live pill under it has nothing left to say. The rule and its measurements
  // live with the timeline model, where the journal fuzzer can reach it
  // (tests/codevalanche-agent-journal-fuzzer.test.mts, invariant e).
  const terminalVerdictAlreadyInTranscript = useMemo(() => hasCodevalancheTerminalVerdictInTranscript({
    projection: input.desktopAgentProjection,
    entries: conversationEntries,
    // Lot E — E4 (Q103): a stopped turn kept on screen from the view's own copy.
    localEntries: visibleLocalEntries,
  }), [input.desktopAgentProjection, conversationEntries, visibleLocalEntries])
  const pendingPromptAlreadyInConversation = useMemo(() => isCodevalancheStudioPendingPromptRepresented({
    turns: visibleConversationTurns,
    prompt: input.pendingPrompt,
    createdAt: input.pendingPromptCreatedAt,
    runId: pendingPromptEntry?.runId,
  }), [visibleConversationTurns, input.pendingPrompt, input.pendingPromptCreatedAt, pendingPromptEntry?.runId])
  const latestRunAlreadyInConversation = useMemo(() => isAgentRunRepresentedInConversation(
    conversationEntries,
    input.latestRun?.id,
  ), [conversationEntries, input.latestRun?.id])
  const isNewConversationDraft = Boolean(input.selectedWorkspace) &&
    isDraftWorkspaceConversationId(input.conversationId) &&
    conversationEntries.length === 0 &&
    visibleLocalEntries.length === 0 &&
    !input.pendingPrompt &&
    !input.latestRun
  // The shelf belongs to any draft that has not been sent yet, INCLUDING one
  // opened from a project's "+". It used to be hidden there on the grounds that
  // such a draft is already bound to its project — but hiding it meant the user
  // could not see which project they were about to run in, nor reach the branch
  // and worktree controls that only exist once a project is known. A draft with
  // zero entries has nothing to move, so showing it cannot move a conversation
  // between projects; `isNewConversationDraft` is what guarantees that, and it
  // is still the whole rule.
  const showProjectPicker = isNewConversationDraft
  // The effort control is driven by the selected model's OWN policy,, so the
  // steps it offers are the steps that model actually accepts — never a fixed
  // six-level scale with most of it inapplicable.
  const selectedChatModelPolicyOption = input.selectedChatModel
    ? toCodevalancheChatModelPolicyOption(input.selectedChatModel)
    : null
  const selectedChatModelBaseEffortLevels = getChatModelAvailableIntelligence(selectedChatModelPolicyOption)
  // Fast mode is resolved from the WHOLE binding (provider, account, model,
  // harness), so switching any one of them re-asks the question rather than
  // carrying a stale answer forward.
  const fastModeAvailability = resolveCodevalancheComposerFastModeForModel(input.selectedChatModel)
  const fastModeBindingKey = fastModeAvailability.available ? fastModeAvailability.bindingKey : null
  // Keyed by the binding, so the toggle cannot survive a model or account
  // change: a different key reads as "off" until this binding is turned on.
  const [fastModeEnabledBindingKey, setFastModeEnabledBindingKey] = useState<string | null>(null)
  const fastModeEnabled = fastModeBindingKey !== null && fastModeBindingKey === fastModeEnabledBindingKey
  // Enabling Fast recomputes the effort contract from the harness's refreshed
  // declaration; it never intersects or extends the base set locally.
  const selectedChatModelEffortContract = recomputeCodevalancheComposerEffortContract({
    baseLevels: selectedChatModelBaseEffortLevels,
    baseDefaultLevel: selectedChatModelPolicyOption?.defaultReasoningEffort ?? null,
    capability: fastModeAvailability.available ? fastModeAvailability.capability : null,
    fastEnabled: fastModeEnabled,
  })
  const selectedChatModelEffortLevels = selectedChatModelEffortContract.levels
  const retainedContextOccupancy = resolveCodevalancheRetainedContextOccupancy({
    projection: input.desktopAgentProjection,
    snapshotOccupancy: input.contextOccupancySnapshot?.occupancy,
  })
  const hasDesktopAgentTrustGate = (
    Boolean(input.desktopAgentProjection?.externalDiff) ||
    Boolean(input.desktopAgentProjection?.externalDiffDecision) ||
    Boolean(input.desktopAgentProjection?.pendingApproval) ||
    Boolean(input.desktopAgentProjection?.pendingRemoteApproval) ||
    Boolean(input.desktopAgentProjection?.runId) ||
    Boolean(input.desktopAgentRevertState)
  )
  const hasRunningWriteReviewCard = input.isRunningAgent &&
    input.runningMode === "write" &&
    Boolean(input.runningReviewCompare)
  const hasResponseTimelineContent = input.isRunningAgent ||
    hasDesktopAgentTrustGate ||
    hasRunningWriteReviewCard ||
    Boolean(input.workspaceRevisionNotice)
  const shouldRenderResponseTimeline = hasResponseTimelineContent && !isNewConversationDraft
  const hasVisibleChatTurnContent = visibleConversationTurns.length > 0 ||
    Boolean(input.pendingPrompt) ||
    Boolean(input.latestRun && !latestRunAlreadyInConversation)
  // The goal card is a composer banner now, not thread content: it no longer
  // decides whether the transcript has something in it.
  const hasGoalCardContent = Boolean(input.activeGoal) ||
    (input.goalListVisible && input.conversationGoals.length > 0)
  // The ledger stands in for a transcript that has not happened yet — but only
  // when there is agent work to stand in FOR. A freshly scaffolded project has
  // one bookkeeping row ("Project created", actor `system`) and nothing else,
  // so the empty-thread rule alone put a card reading "0 runs · 0 tools" above
  // the composer on every New task, which is the first thing a new user sees
  // and explains nothing. `hasCodevalancheStudioAgentActivityToShow` is the
  // question that was missing: did an agent actually do anything here.
  const shouldShowActivityLedgerInThread = !hasVisibleChatTurnContent
    && hasCodevalancheStudioAgentActivityToShow(input.activityLedger)
  const hasVisibleThreadContent = hasVisibleChatTurnContent ||
    shouldRenderResponseTimeline ||
    shouldShowActivityLedgerInThread
  // This count covers the components which form the expensive scrollable
  // transcript. It is derived from render input rather than a DOM measurement,
  // so the first paint can make a bounded mount decision before rows exist.
  /**
   * The visible window (Lot 3, step 7).
   *
   * Measured before this existed, with the silent eighty-entry truncation
   * lifted: a 2 000-entry conversation cost 5.2 s from click to settled, 2.2 s
   * of it in the transcript's own render spans, across 1 000 Markdown subtrees,
   * ending at 500 581 DOM nodes and a 111 MB heap. The turns outside the window
   * are not dropped — they go to the collapsed history region, which keeps them
   * as text for copy, find-in-page, selection and screen readers, and which
   * opens on scroll, on Ctrl+F, on Ctrl+A or on either of its two controls.
   */
  // The message id each turn renders under: what a restored scroll position and
  // a deep link both name, and the only mapping that can turn one into an index.
  const transcriptTurnMessageIds = useMemo(
    () => visibleConversationTurns.map(
      (turn) => turn.steerSegment ? turn.id : turn.serverEntry?.id ?? turn.localEntry?.id ?? null,
    ),
    [visibleConversationTurns],
  )
  const transcriptWindow = useCodevalancheTranscriptWindow({
    conversationKey: input.conversationId,
    totalTurns: visibleConversationTurns.length,
    turnMessageIds: transcriptTurnMessageIds,
    turns: visibleConversationTurns,
    hasUnreadHistory: (input.historyOlderRemaining ?? 0) > 0,
    onRevealUnreadHistory: input.onRequestWholeHistory,
  })
  const {
    windowed: transcriptWindowed,
    renderedFrom: transcriptRenderedFrom,
    renderedCount: transcriptRenderedCount,
    collapsedCount: transcriptCollapsedCount,
    totalTurns: transcriptTotalTurns,
  } = transcriptWindow.window
  const { renderedConversationTurns, collapsedConversationTurns } = useMemo(() => {
    const split = splitCodevalancheTranscriptTurns(
      visibleConversationTurns,
      {
        windowed: transcriptWindowed,
        renderedFrom: transcriptRenderedFrom,
        renderedCount: transcriptRenderedCount,
        collapsedCount: transcriptCollapsedCount,
        totalTurns: transcriptTotalTurns,
      },
    )
    return {
      renderedConversationTurns: split.rendered,
      collapsedConversationTurns: split.collapsed.map((turn) => ({
        id: turn.id,
        role: turn.role,
        title: String(turn.serverEntry?.title ?? turn.localEntry?.title ?? ""),
        body: turn.steerSegment ? turn.body : String(turn.serverEntry?.body ?? turn.localEntry?.body ?? ""),
      })),
    }
  }, [
    visibleConversationTurns,
    transcriptWindowed,
    transcriptRenderedFrom,
    transcriptRenderedCount,
    transcriptCollapsedCount,
    transcriptTotalTurns,
  ])
  // The mount decision is about what will actually be RENDERED, not about how
  // long the conversation is: with the window in place a long thread mounts the
  // same number of turns a short one does.
  const deferredTranscriptSize = renderedConversationTurns.length
    + (input.latestRun && !latestRunAlreadyInConversation ? 1 : 0)
    + (input.pendingPrompt && !pendingPromptAlreadyInConversation ? 1 : 0)
    + (shouldShowActivityLedgerInThread && input.activityLedger ? 1 : 0)
  const hasUploadingAttachments = input.pendingAttachments.some((attachment) => attachment.status === "uploading")
  // A note written beside an element on the page is words to send, like a ready file (annotation wave 1).
  const hasReadyAttachment = input.pendingAttachments.some((attachment) => attachment.status === "ready") || input.composerHasAnnotationNotes === true
  // "Runnable" is an exact binding this machine can execute, not "an object
  // exists". The null check this replaced let a row the host published with a
  // live credential and no executable harness sit in the composer looking
  // ready, and moved the refusal to Send, where it read as a demand to select
  // the thing that was already selected (audit #2).
  //
  // 4B.3: ONE resolution, shared with the container's execution routing. The
  // resolver delegates the runnable verdict to the same readiness rule this used
  // to call directly, and adds the rule routing needs: a selection whose row the
  // catalog no longer holds resolves to nothing rather than to another row, and a
  // non-runnable selection carries no harness and no connection.
  //
  // H90: THE REQUESTED ID, NOT THE RESOLVED ROW'S ID. Asking with
  // `input.selectedChatModel?.id` meant that the exact case this resolver
  // exists to report — a selection the catalog no longer holds — arrived here
  // as `requestedModelId: null`, which the resolver reads as "nothing is
  // selected" and answers with `reason: null`. So the composer refused to send
  // and said nothing at all: the Send button was dead, Enter did nothing, and
  // the "no longer in the model list" banner a few hundred lines below had no
  // reason to render (owner, 2026-09-20, `creator-local:qwen3.8:27b`). The
  // runnable verdict is unchanged — a row that is not in the list still cannot
  // be run — but the refusal now names itself and offers its fix.
  const resolvedModelSelection = resolveCodevalancheStudioModelSelection({
    requestedModelId: input.selectedChatModel?.id ?? input.selectedChatModelId ?? null,
    options: input.selectedChatModel ? [input.selectedChatModel] : [],
    connections: input.providerConnections ?? null,
  })
  const capturedChoiceAvailable = input.selectedChatRunModelChoice ? isAgentChatSelectedRunChoiceAvailable({ choice: input.selectedChatRunModelChoice,
    inventory: input.configuredConnectionInventory, resolved: resolvedModelSelection,
    options: input.orderedChatModelOptions, connections: input.providerConnections }) : null
  const hasSelectedRunnableModel = capturedChoiceAvailable ?? resolvedModelSelection.runnable
  const { selectedPermissionHarnessId, nativePermissionReady, composerModelReason } = resolveCodevalancheStudioPanelComposerModelState(input, hasSelectedRunnableModel, resolvedModelSelection.reason)
  // While a run is working the composer steers THAT run, which already has its
  // model: words typed now reach the agent at its next step whatever the picker
  // says. A model refusal here read as "choose a model, then send again" under a
  // conversation visibly working with that model (owner, 30 Oct 2026). It
  // returns, if it still holds, when the run ends and Send needs a model again.
  const visibleComposerModelReason = input.isRunningAgent ? null : composerModelReason
  // R3 F4: a dead Send with nothing able to run says why (see the resolver).
  const noModelNotice = resolveCodevalancheStudioPanelNoModelNotice(input)
  // The left bar's coordinator card says "No AI" from this same answer (K7).
  usePublishCodevalancheStudioNoAi({ noModelNotice, answered: input.chatModelsStatus !== "loading" && input.chatModelsLoadFailed !== true && !input.readOnlyReason })
  // The SAME resolver the model picker's trigger mark uses, so the glyph in the
  // running row can never name a different vendor than the glyph in the
  // composer above it.
  const selectedChatModelDriverId = getCodevalancheStudioShownModelBrandDriverId({
    selectedModel: input.selectedChatRunModelChoice ? null : input.selectedChatModel,
    choice: input.selectedChatRunModelChoice,
  })
  // An archived conversation is readable, not writable: the composer says so
  // and refuses, rather than reviving a thread the user filed away (D38).
  const composerReadOnlyReason = input.readOnlyReason ?? null
  // ONE list, asked twice: the button reads React state, the Enter key reads
  // the textarea's live value. Both go through the same rule (audit #20).
  function canSubmitComposerPrompt(promptText: string) {
    return canSubmitCodevalancheStudioComposerPrompt({
      promptText,
      readOnlyReason: composerReadOnlyReason,
      hasWorkspace: Boolean(input.selectedWorkspace),
      hasRunnableModel: hasSelectedRunnableModel,
      nativePermissionReady,
      isSubmittingPrompt: input.isSubmittingPrompt,
      isRunningAgent: input.isRunningAgent,
      hasUploadingAttachments,
      hasReadyAttachment,
      blockingNotice: composerReferenceBlockingNotice,
    })
  }
  const canSubmitPrompt = canSubmitComposerPrompt(input.agentPrompt)
  // SOL-24n 0013: the same rule, asked why. A Send the rule refuses says so
  // instead of doing nothing (the model reason is hidden while the list loads).
  function readComposerSubmitBlock(promptText: string) {
    return explainCodevalancheStudioComposerSubmitBlock({
      promptText, readOnlyReason: composerReadOnlyReason, hasWorkspace: Boolean(input.selectedWorkspace),
      hasRunnableModel: hasSelectedRunnableModel, nativePermissionReady, isSubmittingPrompt: input.isSubmittingPrompt,
      isRunningAgent: input.isRunningAgent, hasUploadingAttachments, hasReadyAttachment, blockingNotice: composerReferenceBlockingNotice,
      modelsLoading: input.chatModelsStatus === "loading",
      modelReason: composerModelReason ? studioT(composerModelReason.message.key, composerModelReason.message.values) : null,
      permissionChecking: input.nativePermissionDiscoveryStatus !== "error",
    })
  }
  function explainComposerSubmitBlock(promptText: string): string | null {
    const block = readComposerSubmitBlock(promptText)
    return block === null ? null : block.kind === "text" ? block.text : studioT(block.key)
  }
  const holdComposerSend = useCodevalancheStudioComposerHeldSend({
    conversationId: input.conversationId,
    agentPrompt: input.agentPrompt,
    canSubmitPrompt,
    isRunningAgent: input.isRunningAgent,
    isSubmittingPrompt: input.isSubmittingPrompt,
    composerFormRef,
    readComposerSubmitBlock,
    explainComposerSubmitBlock,
    onComposerValidationError: input.onComposerValidationError,
  })
  // Send stays pressable while it can say why it cannot go (no dead control).
  const canPressSend = canSubmitPrompt || explainComposerSubmitBlock(input.agentPrompt) !== null
  /**
   * The same gate evaluated for a prompt TYPED AT THIS INSTANT rather than for
   * the live text. The `studio.interactive` milestone below claims "a prompt
   * typed now would be accepted"; read against the live prompt — empty on every
   * idle boot — that gate never opened, and the installed 0.2.7378 candidate
   * reported session.restored and selection.authorized but never
   * studio.interactive (0 of 126 boots in the owner's main.log). Every other
   * condition (workspace, runnable model, no run in flight, no blocking notice)
   * is still the real one.
   */
  const canSubmitTypedPrompt = canSubmitComposerPrompt("typed")
  /**
   * The composer textarea's own gate, named once because two things read it:
   * the element's `disabled`, and the `studio.interactive` boot milestone
   * below, which must not claim an enabled composer from a second expression
   * that could drift from this one.
   *
   * NARROWER THAN THE SUBMIT GATE on purpose: the box stays typable with no
   * runnable model, so a person can write while the catalog loads.
   */
  const composerTextareaDisabled = !input.selectedWorkspace || composerReadOnlyReason !== null
  // Audit UI-01: a follow-up the run cannot take its references with is not
  // queued (the steer carried the text only; a queued row was refused later).
  const canQueuePrompt = canQueueAgentChatFollowUp({ hasWorkspace: Boolean(input.selectedWorkspace),
      isRunning: input.isRunningAgent, promptText: input.agentPrompt, readOnlyReason: composerReadOnlyReason,
      hasUploadingAttachments, blockingNotice: composerReferenceBlockingNotice })

  /**
   * THE BOOT'S ONE READINESS SNAPSHOT, consumed rather than re-derived.
   *
   * The panel used to answer "is the composer usable" from the element alone,
   * which cannot see an `inert` ancestor or the cover above it. It now reads
   * the layout's authority; outside a gated tree the snapshot is fully ready,
   * so a panel mounted alone behaves exactly as it did.
   */
  useCodevalancheStudioComposerBootMilestones(input, composerTextareaDisabled, hasSelectedRunnableModel, canSubmitTypedPrompt)

  const runPlanHudView = buildCodevalancheStudioRunPlanHud({
    isRunningAgent: input.isRunningAgent,
    plan: input.runPlan,
    runningReviewCompare: input.runningReviewCompare,
    latestReviewCompare: input.latestReviewCompare,
    latestRun: input.latestRun,
  })
  const conversationTasks = isNewConversationDraft ? null : selectShownCodevalancheConversationTasks(input) // f64: kept per conversation
  const composerBannerStack = buildCodevalancheStudioComposerBannerStack({
    hasActiveGoal: hasGoalCardContent,
    hasPendingApproval: false,
    // #159: the panel exists exactly when it lists a row, by the panel's own rule.
    // Owner mockup (24 Oct 2026): waiting messages are faded bubbles in the conversation; the panel is only an old local queue's decision.
    queuedPromptCount: input.queueMigrationConflict ? 1 : 0,
    hasUnavailableMode: false,
    hasRunPlanHud: runPlanHudView.visible,
    hasUsageLimitWarning: Boolean(input.usageLimitWarning), hasConversationTasks: conversationTasks !== null,
  })
  const followUpNotice = buildCodevalancheStudioComposerFollowUpNotice({
    isRunningAgent: input.isRunningAgent,
    capability: input.followUpCapability,
    steers: input.followUpSteers,
    harnessLabel: input.followUpHarnessLabel,
  })
  const hasComposerBannerStack = composerBannerStack.length > 0
  const hasOperationalComposerBanners = composerBannerStack.some((item) => item.group === "operational")
  // The banner-stack model is the sequencer: it decides which panels exist, what
  // order they stack in, and — the one geometry bit it owns — whether each panel
  // has another fused panel directly above it. All three fused panels read that
  // bit from here; none of them re-derives it, and none of them hard-codes a top
  // radius any more.
  const queueBanner = composerBannerStack.find((item) => item.kind === "queue")
  // The run-plan HUD is a free-floating pill, not a banner fused to the composer's
  // top edge — it must not flip the composer into its "attached banner" chrome.
  const hasComposerChromeBanners = composerBannerStack.some((item) => item.kind !== "run-hud")
  const hasComposerTopChrome = hasComposerChromeBanners
  const { harnessUiCommandDisabledReason, invokeHarnessUiCommand } = useCodevalancheStudioHarnessUiCommands({
    input, composerFormRef, currentCommandBindingRef, commandBinding, visibleConversationTurns, studioTranslator,
    fastModeAvailability, fastModeBindingKey, fastModeEnabled, selectedChatModelEffortLevels,
  })
  const harnessDeclaredSlashCommands = harnessCommandCatalog.binding === commandBinding ? harnessCommandCatalog.commands : []
  // Owner (4 Oct 2026): a harness that runs its own /goal keeps it; Codevalanche's goal serves every other harness (R3 FB2).
  const codevalancheGoalActive = Boolean(input.onSetConversationGoal) && !harnessDeclaredSlashCommands.some((command) => command.name === "goal" && command.delivery?.kind === "native")
  const localCommandNames = new Set(CODEVALANCHE_LOCAL_COMMANDS.map((command) => command.name))
  const declaredCommands = [...CODEVALANCHE_LOCAL_COMMANDS, ...harnessDeclaredSlashCommands.filter((command) => !localCommandNames.has(command.name))]
  const availableUiTargets = new Set(CODEVALANCHE_COMMAND_UI_TARGETS.filter((target) => harnessUiCommandDisabledReason(target) === null))
  const slashMenuCommands: CodevalancheStudioHarnessSlashCommand[] = appendCodevalancheRecipeCommands(normalizeCodevalancheStudioHarnessSlashCommands(declaredCommands, { availableUiTargets })
    .filter((command) => command.id !== "goal" || !codevalancheGoalActive)
    .filter((command) => !["supabase","notion","vercel","cloudflare"].includes(command.id))
    .map((command) => ({ ...command, disabledReason: command.delivery?.kind === "ui" ? harnessUiCommandDisabledReason(command.delivery.target) : command.disabledReason ?? null })), recipes.ready ? recipes.recipes : [])
  if (recipes.ready && recipes.recipes.length < RECIPE_LIMIT) slashMenuCommands.splice(0, slashMenuCommands.length, ...appendCodevalancheNewRecipeCommand(slashMenuCommands, { title: studioT("studio.recipes.new"), description: studioT("studio.recipes.newDescription") }))
  if (codevalancheGoalActive) slashMenuCommands.unshift({
    id: "goal", label: "/goal", title: "goal", kind: "insert", source: "app",
    description: studioT("studio.goal.objectiveLabel"), insertText: "/goal ",
  })
  slashMenuCommands.push(...connectedServiceCommands(connectedServices.available, service=>studioT("studio.services.slash",{service})))
  const slashCommandOptions = slashCommandTrigger
    ? filterCodevalancheStudioSlashCommands(slashCommandTrigger.query, slashMenuCommands)
    : []
  const nativeCommandStatus = !commandDriverId || !commandHarnessId || !commandConnectionId || !commandWorkspaceRoot ? "unavailable"
    : harnessCommandCatalog.binding === commandBinding ? harnessCommandCatalog.status : "loading"
  const slashCommandNotice = nativeCommandStatus === "loading"
    ? studioT("studio.composer.nativeCommandsLoading")
    : nativeCommandStatus === "partial" && harnessDeclaredSlashCommands.some((command) => command.delivery?.kind === "native" || command.delivery?.kind === "prompt")
      ? studioT("studio.composer.nativeCommandsPartial")
      : nativeCommandStatus !== "ready" ? studioT("studio.composer.nativeCommandsUnavailable") : null
  const slashCommandMenuOpen = Boolean(commandMenuRequested && (slashMenuCommands.length > 0 || commandDriverId && commandHarnessId && commandConnectionId && commandWorkspaceRoot))
  // D25: the add menu used to offer "Slash commands" unconditionally, so on a
  // harness that declares none (the Claude CLI declares none) the click typed a
  // stray "/" and nothing opened. The entry now carries the same
  // reason-or-null affordance the attachment entry does. A live run is no reason (owner, 11 Oct 2026).
  const declaredSlashCommandAffordance = resolveCodevalancheStudioSlashCommandAffordance({
    commands: slashMenuCommands,
    hasWorkspace: Boolean(input.selectedWorkspace) && !composerReadOnlyReason,
    harnessLabel: input.selectedChatModel?.label ?? null,
  })
  const slashCommandAffordance: ReturnType<typeof resolveCodevalancheStudioSlashCommandAffordance> = commandDriverId && commandHarnessId && commandConnectionId && commandWorkspaceRoot
    && input.selectedWorkspace && !composerReadOnlyReason ? { state: "enabled", disabledReason: null } : declaredSlashCommandAffordance
  // The affordance carries a locale KEY, not a sentence: the reason renders on
  // the same menu row as the translated "Slash commands" label, so an English
  // string here would be a bilingual row. Translated once, here, at the render
  // boundary.
  const slashCommandsDisabledReason = slashCommandAffordance.disabledReason === null
    ? null
    : studioT(slashCommandAffordance.disabledReason.key, slashCommandAffordance.disabledReason.values)
  const activeSlashCommand = slashCommandOptions[slashCommandActiveIndex] || null
  const activeSlashCommandDescendant = activeSlashCommand
    ? `${CODEVALANCHE_STUDIO_SLASH_COMMAND_MENU_ID}-${activeSlashCommand.id}`
    : undefined
  const projectPickerQueryNormalized = normalizeConversationSearchNeedle(projectPickerQuery)
  // The picker lists projects only: not the Tasks home (its own "Individual task" choice), not a task's
  // own workspace (20 Oct 2026: "Task: New task (task)"), not an archived project (the boards hide those).
  const archivedProjects = useCodevalancheStudioArchivedProjects()
  const tasksHomeWorkspace = resolveTasksHomeWorkspace(input.workspaces, rememberedTasksHomeWorkspaceId)
  const projectPickerWorkspaces = input.workspaces.filter((workspace) => workspace.id !== tasksHomeWorkspace?.id
    && workspace.reservedRole !== "projectless_task" && workspace.reservedRole !== "tasks_home" && !(workspace.id in archivedProjects))
  const filteredProjectWorkspaces = projectPickerQueryNormalized
    ? projectPickerWorkspaces.filter((workspace) => normalizeConversationSearchNeedle(workspace.name).includes(projectPickerQueryNormalized))
    : projectPickerWorkspaces
  const isIndividualTaskContext = Boolean(input.selectedWorkspace && (
    input.selectedWorkspace.id === tasksHomeWorkspace?.id || input.selectedWorkspace.reservedRole === "projectless_task"))
  // A chosen-but-not-yet-created folder is what the chip must say, because it
  // is where the next send will land. Showing the OLD project there would be a
  // chip that names one place while the run goes to another.
  const projectSwitchStatus = describeCodevalancheStudioProjectSwitch(projectSwitch, input.selectedWorkspace?.id) // Lot G — G1 (UI-14)
  const selectedProjectLabel = pendingFolderPath
    ? codevalancheProjectNameFromPath(pendingFolderPath)
    : isIndividualTaskContext
      ? studioT("studio.core.individualTask") // Lot G — G1 (UI-14)
      : input.selectedWorkspace?.name || studioT("studio.controls.project.general")

  const referenceActions = createCodevalancheStudioComposerReferenceActions({
    input, router, isNewConversationDraft, tasksHomeWorkspace, isCreatingContextWorkspace,
    setIsCreatingContextWorkspace, setContextWorkspaceError, setProjectSwitch,
    selectDraftConversationWorkspace, rememberedTasksHomeWorkspaceId, setRememberedTasksHomeWorkspaceId,
    setProjectPickerOpen, setProjectPickerQuery, composerTriggerMenu, setComposerTriggerMenu,
    dismissedComposerTriggerTokenRef, slashCommandTrigger, setSlashCommandTrigger: setBoundSlashCommandTrigger,
    setSlashCommandActiveIndex, slashCommandAffordance, composerReferencesDeliverable,
    setComposerReferences, invokeHarnessUiCommand, slashMenuCommands,
    invokeRecipe: (recipe) => setRecipeUse({recipe,prompt:input.chatInputRef.current?.value ?? input.agentPrompt,binding:commandBinding}),
    createRecipe: ({ text, rest }) => {
      if (rest !== (input.chatInputRef.current?.value ?? input.agentPrompt)) input.onChangeAgentPrompt(rest)
      setRecipeDraft({ id: crypto.randomUUID(), name: "", text })
    },
    isHarnessCommandScopeCurrent: () => currentCommandBindingRef.current === commandBinding,
    acceptsUiCommandArguments: (target) => commandHarnessId === "claude-code" && (target === "model" || target === "effort" || target === "fast"),
    prepareHarnessCommandInvocation: async (text) => prepareBoundHarnessInvocation(text),
    expandHarnessPromptCommand: async (command, args) => {
      if (currentCommandBindingRef.current !== commandBinding || harnessCommandCatalog.binding !== commandBinding || !harnessCommandCatalog.catalog
        || !commandWorkspaceRoot || !commandDriverId || !commandHarnessId || !commandConnectionId) throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.harnessCommandBindingChanged, studioT("studio.composer.harnessCommandBindingChanged"))
      const invocation = await prepareBoundHarnessInvocation(`/${command.id}${args ? ` ${args}` : ""}`)
      if (!invocation) return null
      if (invocation.kind !== "prompt") throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.harnessPromptExpansionFailed, invocation.kind === "unsupported" ? invocation.reason : studioT("studio.composer.harnessPromptExpansionFailed"))
      return invocation.text
    },
  })
  const {
    selectComposerWorkspace, dismissComposerTriggerMenu, focusComposerAt,
    handleQuoteSelection, executeSlashCommand, invokeTypedSlashCommand,
  } = referenceActions

  // f63: a plan proposed in plan mode gets "Implement plan":
  // leave plan mode, then ask for the plan as the next message.
  const planImplementationBusy = Boolean(input.isRunningAgent || input.isSubmittingPrompt)
  const planImplementationEntries = input.conversation?.entries
  const planImplementationPermission = useMemo(() => {
    if (!input.nativePermissionPolicyReady || composerReadOnlyReason || pendingFolderPath || planImplementationBusy) {
      return null
    }
    return resolveCodevalancheStudioPlanImplementationOffer({
      permission: input.nativePermission, catalog: input.nativePermissionCatalog,
      advertisedModeIds: input.nativePermissionVocabulary?.profiles.map(profile => profile.id) ?? [],
      busy: false,
      entries: buildCodevalancheStudioPlanImplementationEntries(planImplementationEntries ?? [], input.localEntries),
    })
  }, [
    input.nativePermissionPolicyReady,
    composerReadOnlyReason,
    pendingFolderPath,
    planImplementationBusy,
    input.nativePermission,
    input.nativePermissionCatalog,
    input.nativePermissionVocabulary,
    planImplementationEntries,
    input.localEntries,
  ])
  function implementPlan() {
    return executeCodevalancheStudioPlanImplementation({
      permission: planImplementationPermission,
      composerFormRef,
      chatInputRef: input.chatInputRef,
      agentPrompt: input.agentPrompt,
      body: buildCodevalancheStudioPlanImplementationMessage(studioT("studio.planReady.message"), input.chatInputRef.current?.value ?? input.agentPrompt),
      onSelectNativePermission: input.onSelectNativePermission,
      onChangeAgentPrompt: input.onChangeAgentPrompt,
      buildSubmission: buildFastModeSubmission,
      onRunAgentLoop: input.onRunAgentLoop,
    })
  }

  // Sizes the editor, which stays beside Send at every length and wraps its
  // text before Send (owner, 10 Oct 2026, "like Claude"; see the hook).
  useCodevalancheStudioComposerEditorLayout({
    textareaRef: input.chatInputRef, value: input.agentPrompt, densityScale: composerDensityScale,
    // The recording strip lives in the run bar (9 Oct 2026); starting or
    // ending a recording still re-measures the textarea.
    isVoiceRecording, layoutKey: isNewConversationDraft,
  })
  const submitPreparation = useCodevalancheComposerVoiceSubmit({
    chatInputRef: input.chatInputRef, composerFormRef, dictationOwnerRef, isVoiceRecording, voiceFinishRef,
  })
  const submitActions = useCodevalancheStudioComposerSubmitActions({
    input, composerKeymap, composerFormRef, fileInputRef,
    folderInputRef, composerOwnerRef: voiceModeOwnerRef, submitPreparation, composerTriggerMenu, dismissComposerTriggerMenu,
    focusComposerAt, executeSlashCommand, invokeTypedSlashCommand, selectComposerWorkspace, slashCommandOptions, slashCommandActiveIndex,
    slashCommandMenuOpen, slashCommandMenuRef, setSlashCommandActiveIndex, setSlashCommandTrigger: setBoundSlashCommandTrigger, isNewConversationDraft,
    canSubmitPrompt, canQueuePrompt,
    canSubmitComposerPrompt, explainComposerSubmitBlock, holdComposerSend, composerReadOnlyReason, composerReferenceBlockingNotice, composerAttachmentAffordance, hasUploadingAttachments,
    fastModeAvailability, fastModeBindingKey, fastModeEnabled, handleAdoptFolder, handleCreateContextWorkspace,
    composerExecutionContext: projectContextOwner.composerExecutionContext,
    setEnvironmentSelection: projectContextOwner.setEnvironmentSelection,
    selectDraftConversationWorkspace, pendingFolderPath, setPendingFolderPath, previewAttachment, closeAttachmentPreview,
    adjustAttachmentPreviewZoom, codevalancheGoalActive,
  })
  const {
    buildFastModeSubmission,
  } = submitActions

  const recipeContext = resolveCodevalancheStudioRecipeContext({
    selectedChatModel: input.selectedChatModel, selectedChatModelId: input.selectedChatModelId,
    nativePermissionPolicyReady: input.nativePermissionPolicyReady, nativePermission: input.nativePermission,
    hasSelectedRunnableModel, orderedChatModelOptions: input.orderedChatModelOptions,
  })
  const modelOfferKey = `${input.conversationId ?? ""}:${input.selectedChatModelId ?? ""}`
  const recipePinError = recipeUse ? checkRecipePin(recipeUse.recipe,recipeContext) : null
  const recipeUseError = recipeUse && (!recipes.ready || !isRecipeDraftCurrent(recipeUse.recipe,recipes.recipes)) ? studioT("studio.recipes.changed") : recipePinError ? studioT(`studio.recipes.${recipePinError}`)
    : recipeUse && (recipeUse.binding !== commandBinding || recipeUse.prompt !== (input.chatInputRef.current?.value ?? input.agentPrompt) || composerReadOnlyReason) ? studioT("studio.composer.harnessCommandBindingChanged") : undefined
  return (
    <CodevalancheRecipePinProvider model={input.selectedChatModel && recipeContext.harnessId && hasSelectedRunnableModel ? {id:input.selectedChatModel.id,label:input.selectedChatModel.label,harnessId:recipeContext.harnessId}:undefined}
      permission={input.nativePermissionPolicyReady && input.nativePermission ? {harnessId:input.nativePermission.contractId,value:input.nativePermission.value}:undefined}>
    {recipeUse ? <CodevalancheStudioPanelBoundary name="recipe-dialog" resetKey={recipeUse.recipe.id}><CodevalancheUseRecipeDialog key={recipeUse.recipe.id} recipe={recipeUse.recipe} error={recipeUseError} onClose={()=>setRecipeUse(null)} onApply={text=>{
      if(recipeUseError || checkRecipePin(recipeUse.recipe,recipeContext))return
      if(!isRecipeDraftCurrent(recipeUse.recipe,loadRecipes(window.localStorage,[])))throw new RecipeError("changed")
      const prompt=recipeUse.prompt
      const trigger=detectCodevalancheStudioSlashCommandTrigger({value:prompt,selectionStart:input.chatInputRef.current?.selectionStart ?? prompt.length,selectionEnd:input.chatInputRef.current?.selectionEnd ?? prompt.length})
      const next=trigger?replaceCodevalancheStudioSlashCommandToken(prompt,trigger,text).value:text
      input.onChangeAgentPrompt(next);setRecipeUse(null);focusComposerAt(next.length)
    }}/></CodevalancheStudioPanelBoundary>:null}
    {recipeDraft ? (
      <CodevalancheStudioPanelBoundary name="recipe-editor" resetKey={recipeDraft.id}>
        <CodevalancheRecipeEditor key={recipeDraft.id} recipe={recipeDraft} title={studioT("studio.recipes.new")} saveError={recipes.error}
          onClose={()=>{setRecipeDraft(null);focusComposerAt((input.chatInputRef.current?.value ?? input.agentPrompt).length)}}
          onSave={(recipe,fail)=>recipes.update(current=>[...current,recipe],fail)}/>
      </CodevalancheStudioPanelBoundary>
    ) : null}
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {/* The conversation column: studio notices are kept inside it (studioToastPlacement.ts). */}
      <section data-studio-toast-bounds="" className="cv-visual-chat relative flex h-full min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-[var(--codevalanche-studio-panel-bg)]">
        {input.selectedWorkspace && input.conversationId ? (
          <CodevalancheStudioPanelBoundary name="backdrop" resetKey={input.conversationId}>
            <ConversationBackdrop workspaceId={input.selectedWorkspace.id} conversationId={input.conversationId} />
          </CodevalancheStudioPanelBoundary>
        ) : null}
        <CodevalancheStudioPanelBoundary name="transcript" resetKey={input.conversationId ?? ""}>
        <CodevalancheStudioChatTranscriptView {...{
          input, chatTranscriptSurfaceId, collapsedConversationTurns, conversationEntries, deferredTranscriptSize,
          followUpNotice, handleQuoteSelection, hasVisibleThreadContent,
          isNewConversationDraft, latestRunAlreadyInConversation, openAttachmentPreview, pendingPromptAlreadyInConversation, renderedConversationTurns,
          selectedChatModelDriverId, shouldRenderResponseTimeline, shouldShowActivityLedgerInThread, studioTranslator, terminalVerdictAlreadyInTranscript,
          transcriptOriginLabelByEntryId, transcriptOriginPresentation, transcriptWindow, visibleConversationTurns, visibleLocalEntries, readAloudVoice: voiceDictation.voiceModePreferences,
        }} />
        </CodevalancheStudioPanelBoundary>

        {input.selectedChatModelId !== undefined ? (
          <CodevalancheStudioPanelBoundary name="continue-local" resetKey={modelOfferKey}>
            <CodevalancheStudioContinueLocalOffer
              workspaceId={input.selectedWorkspace?.id ?? null}
              conversationId={input.conversationId}
              options={input.orderedChatModelOptions}
              selectedChatModelId={input.selectedChatModelId}
              onSelectChatModelId={input.onSelectChatModelId}
            />
          </CodevalancheStudioPanelBoundary>
        ) : null}
        {input.continueAlternateModel ? (
          <CodevalancheStudioPanelBoundary name="continue-alternate" resetKey={modelOfferKey}>
            <CodevalancheStudioContinueAlternateModelOffer
              {...input.continueAlternateModel}
              options={input.orderedChatModelOptions}
              inventory={input.configuredConnectionInventory}
              limitFlags={input.providerUsageLimitFlags}
            />
          </CodevalancheStudioPanelBoundary>
        ) : null}

        <CodevalancheStudioPanelBoundary name="connected-services" resetKey={input.conversationId}>
          <ConnectedServiceConversation
            key={JSON.stringify([input.selectedWorkspace?.id, input.conversationId])}
            workspaceId={input.readOnlyReason ? null : input.selectedWorkspace?.id ?? null}
            actions={connectedServices.actions}
            available={connectedServices.available}
            failed={connectedServices.failed}
            folderMissing={connectedServices.folderMissing}
          />
        </CodevalancheStudioPanelBoundary>

        {input.usageLimitWarning?.severity === "reached" && !input.isRunningAgent && !input.isSubmittingPrompt && !input.readOnlyReason && (
          <CodevalancheStudioPanelBoundary name="quota-recovery" resetKey={modelOfferKey}>
            <CodevalancheQuotaRecoveryRow
              options={input.orderedChatModelOptions}
              selectedModelId={input.selectedChatModelId ?? ""}
              onSelectModel={input.onSelectChatModelId}
              onOpenModelPicker={() => { input.onSetChatModelPickerView("models"); input.onSetChatModelPickerOpen(true) }}
            />
          </CodevalancheStudioPanelBoundary>
        )}

        {planImplementationPermission && (
          <CodevalancheStudioPanelBoundary name="plan-ready" resetKey={input.latestRun?.id ?? input.conversationId}>
            <CodevalanchePlanReadyRow onImplement={() => { void implementPlan() }} />
          </CodevalancheStudioPanelBoundary>
        )}

        <CodevalancheStudioPanelBoundary name="project-links" resetKey={input.conversationId}>
          <CodevalancheStudioProjectsAgentLinks workspaceId={input.selectedWorkspace?.id ?? null} conversationId={input.conversationId ?? null}
            running={!!input.isRunningAgent} />
        </CodevalancheStudioPanelBoundary>

        <CodevalancheStudioPanelBoundary name="composer" editorRef={input.chatInputRef} resetKey={input.conversationId ?? ""}>
        <CodevalancheStudioChatComposerView {...{
          compaction,
          input, attachmentPreviewState, projectContextOwner, referenceActions, submitActions,
          activeSlashCommandDescendant, attachmentPreviewZoomPercent, canQueuePrompt, canSubmitPrompt: canPressSend,
          composerAttachmentAffordance, composerBannerStack, composerFooterLayout, composerFormRef, composerReadOnlyReason,
          composerReferenceBlockingNotice, composerReferenceEntries, composerReferencesDeliverable, composerTextareaDisabled, composerTriggerMenu,
          dismissedComposerTriggerTokenRef, fastModeAvailability, fastModeBindingKey, fastModeEnabled, fileInputRef,
          filteredProjectWorkspaces, folderInputRef, followUpNotice, hasComposerBannerStack,
          hasComposerTopChrome, hasGoalCardContent, hasOperationalComposerBanners, isDraggingFiles,
          isIndividualTaskContext, isNewConversationDraft, isVoiceRecording,
          noModelNotice, projectPickerOpen, projectPickerQuery, projectPickerWorkspaces, projectSwitchStatus,
          queueBanner, retainedContextOccupancy, runPlanHudView, conversationTasks, selectedChatModelBaseEffortLevels,
          selectedChatModelEffortLevels, selectedChatModelPolicyOption, selectedPermissionHarnessId, selectedModelReason: visibleComposerModelReason, selectedProjectLabel, setComposerTriggerMenu, setFastModeEnabledBindingKey, setIsDraggingFiles, setIsVoiceRecording, setProjectPickerQuery, setSlashCommandActiveIndex, showProjectPicker,
          slashCommandActiveIndex, slashCommandMenuOpen, slashCommandMenuRef, slashCommandOptions,
          slashCommandsDisabledReason, slashCommandNotice, slashMenuCommands, studioTranslator, sendVoiceModeUtterance, tasksHomeWorkspace,
          voiceDictation, voiceFinishRef, voiceModeOwnerId, voiceModeReplyRef,
        }} />
        </CodevalancheStudioPanelBoundary>
      </section>
    </div>
    </CodevalancheRecipePinProvider>
  )
}
