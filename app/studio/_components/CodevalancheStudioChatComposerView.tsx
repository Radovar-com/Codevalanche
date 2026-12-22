"use client"
import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"
import { X } from "@/components/ui/icons"
import { CodevalancheComposerConversationLinks } from "./CodevalancheConversationLinkChip"
import { useCodevalancheComposerConversationLinks } from "./useCodevalancheComposerConversationLinks"
import { useGithubTaskComposer } from "./useGithubTaskComposer"
import { CodevalancheGithubTaskCard } from "./CodevalancheGithubTaskCard"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { CodevalancheStudioCoordinatorFinishedBar, CodevalancheStudioCoordinatorNoAi } from "./CodevalancheStudioCoordinatorNotices.tsx"
import { CodevalancheStudioAgentBands } from "./CodevalancheStudioAgentBands.tsx"
import { useAgentChatBlockingSlot } from "./containers/agentChatBlockingSlot"
import type { ComponentProps, Dispatch, FormEvent, ReactNode, RefObject, SetStateAction } from "react"
import { Button } from "@/components/ui/button"
import { Banner } from "@/components/ui/banner"
import { InlineChip } from "./InlineChip"
import { translateCodevalancheStudio as studioT, translateCodevalancheStudioMessage, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { buildStudioLargePasteRecoveryPrompt } from "./containers/studioChatAttachmentModel"
import { readStudioComposerPastedAttachmentText } from "./codevalancheStudioComposerPasteModel"
import { CodevalancheStudioNativePermissionPicker } from "./CodevalancheStudioNativePermissionPicker"
import { useCodevalancheStudioCoordinatorConversationRole } from "./useCodevalancheStudioCoordinatorConversationRole.ts"
import { CodevalancheStudioSlashCommandMenu } from "./CodevalancheStudioSlashCommandMenu"
import { CodevalancheStudioChatProjectContextPicker } from "./CodevalancheStudioChatProjectContextPicker"
import { CodevalancheStudioComposerEnvironmentPicker, ManualCheckoutRecovery } from "./CodevalancheStudioComposerEnvironmentPicker"
import { CodevalancheStudioNewTaskPlace } from "./CodevalancheStudioNewTaskPlace"
import { CodevalancheStudioCompanionMount } from "./CodevalancheStudioCompanionMount"
import { readCodevalancheAgentStudioDisplayStatus } from "../../../lib/agent/codevalancheAgentRunStatusTable.ts"
import { CodevalancheStudioComposerEditorRow, CodevalancheStudioComposerVoiceControls } from "./CodevalancheStudioComposerEditorRow"
import { CodevalancheStudioComposerBannerStack } from "./CodevalancheStudioComposerBannerStack"
import type { CodevalancheConversationTaskList } from "@/lib/agent/codevalancheConversationTasks.ts"
import { CodevalancheStudioComposerModelControls } from "./CodevalancheStudioComposerModelControls"
import { CodevalancheStudioComposerLiveSettingNote } from "./CodevalancheStudioComposerLiveSettingNote"
import { CodevalancheStudioChatAttachmentPreviewDialog } from "./CodevalancheStudioChatAttachmentPreviewDialog"
import {
  CodevalancheStudioChatPendingAttachments,
  CodevalancheStudioComposerAddMenu,
  CodevalancheStudioComposerModelNotice,
  CodevalancheStudioComposerReferenceChips,
  CodevalancheStudioComposerReferenceMenu,
} from "./CodevalancheStudioChatComposerAttachments"
import { CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS, CODEVALANCHE_STUDIO_SLASH_COMMAND_MENU_ID } from "./codevalancheStudioChatPanelShared"
import { memo, useLayoutEffect, useRef } from "react"
import { CodevalancheStudioComposerForm, CodevalancheStudioComposerSurface, guardWebKitComposerClick } from "./CodevalancheStudioComposerSurface"
import { buildCodevalancheStudioComposerBannerStack } from "./codevalancheStudioComposerBannerStackModel"
import { buildCodevalancheStudioComposerFollowUpNotice } from "./codevalancheStudioComposerFollowUpNoticeModel"
import { buildCodevalancheStudioRunPlanHud } from "./codevalancheStudioRunPlanHudModel"
import { resolveCodevalancheStudioComposerAttachmentAffordance } from "./codevalancheStudioChatPanelModel"
import { resolveCodevalancheComposerFastModeForModel } from "./codevalancheComposerFastModeBinding"
import { toCodevalancheChatModelPolicyOption, getChatModelAvailableIntelligence } from "./codevalancheChatModelPolicy"
import { CODEVALANCHE_STUDIO_OPEN_SETUP_GUIDE_EVENT, type resolveCodevalancheStudioComposerNoModelNotice } from "./codevalancheStudioComposerFirstRun"
import { CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT } from "./codevalancheStudioNavigationEvents"
import { resolveCodevalancheStudioModelSelection } from "./codevalancheStudioResolvedModelSelection"
import { describeCodevalancheStudioProjectSwitch } from "./codevalancheStudioProjectSwitchStatus"
import { resolveTasksHomeWorkspace } from "./codevalancheStudioSidebarOrganizerModel"
import type { CodevalancheStudioHarnessSlashCommand } from "./codevalancheStudioSlashCommands"
import type { StudioComposerReferenceTrigger } from "./codevalancheStudioComposerTriggerModel"
import { useCodevalancheComposerVoiceDictation } from "./useCodevalancheComposerVoiceDictation"
import { useCodevalancheStudioComposerFooterLayout } from "./useCodevalancheStudioComposerFooterLayout"
import { useCodevalancheChatAttachmentPreviewState } from "./useCodevalancheChatAttachmentPreview"
import { useCodevalancheComposerProjectContext } from "./useCodevalancheComposerProjectContext"
import { createNewTaskFolderActions } from "./codevalancheStudioNewTaskFolderActions"
import { createCodevalancheStudioComposerReferenceActions } from "./codevalancheStudioComposerReferenceActions"
import { useCodevalancheStudioComposerSubmitActions } from "./useCodevalancheStudioComposerSubmitActions"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import type { CodevalancheVoiceFinishOutcome } from "./codevalancheComposerVoiceModel"
import { useCodevalancheVoiceModeShowsChat } from "./codevalancheVoiceModeLive"
import { CodevalancheStudioRunOnPicker, useCodevalancheStudioRunOn, useCodevalancheStudioRunOnSubmit } from "./CodevalancheStudioRunOnPicker"


type SubmitActions = ReturnType<typeof useCodevalancheStudioComposerSubmitActions>

type Props = {
  input: CodevalancheStudioChatPanelProps
  /** Local gallery transport. The preview supplies its own model and voice state. */
  isolatedPreview?: {
    formId: string
    slashMenuId: string
    captureDictation: NonNullable<ComponentProps<typeof CodevalancheStudioComposerVoiceControls>["capturePreview"]>
    modelControls?: ReactNode
    voiceSurface?: ComponentProps<typeof CodevalancheStudioComposerVoiceControls>["voicePreview"]
  }
  compaction?: ComponentProps<typeof CodevalancheStudioComposerModelControls>["compaction"]
  attachmentPreviewState: ReturnType<typeof useCodevalancheChatAttachmentPreviewState>
  projectContextOwner: ReturnType<typeof useCodevalancheComposerProjectContext>
  referenceActions: ReturnType<typeof createCodevalancheStudioComposerReferenceActions>
  // A local transport handles its own submit and has no native draft to prepare.
  submitActions: Omit<SubmitActions, "prepareComposerFormSubmit"> & Partial<Pick<SubmitActions, "prepareComposerFormSubmit">>
  activeSlashCommandDescendant: string | undefined
  attachmentPreviewZoomPercent: number
  canQueuePrompt: boolean
  canSubmitPrompt: boolean
  composerAttachmentAffordance: ReturnType<typeof resolveCodevalancheStudioComposerAttachmentAffordance>
  composerBannerStack: ReturnType<typeof buildCodevalancheStudioComposerBannerStack>
  composerFooterLayout: ReturnType<typeof useCodevalancheStudioComposerFooterLayout>["composerFooterLayout"]
  composerFormRef: ReturnType<typeof useCodevalancheStudioComposerFooterLayout>["composerFormRef"]
  composerReadOnlyReason: string | null
  composerReferenceBlockingNotice: string | null
  composerReferenceEntries: ComponentProps<typeof CodevalancheStudioComposerReferenceChips>["references"]
  composerReferencesDeliverable: boolean
  composerTextareaDisabled: boolean
  composerTriggerMenu: StudioComposerReferenceTrigger | null
  dismissedComposerTriggerTokenRef: RefObject<string | null>
  fastModeAvailability: ReturnType<typeof resolveCodevalancheComposerFastModeForModel>
  fastModeBindingKey: string | null
  fastModeEnabled: boolean
  fileInputRef: RefObject<HTMLInputElement | null>
  filteredProjectWorkspaces: CodevalancheStudioChatPanelProps["workspaces"]
  folderInputRef: RefObject<HTMLInputElement | null>
  followUpNotice: ReturnType<typeof buildCodevalancheStudioComposerFollowUpNotice>
  hasComposerBannerStack: boolean
  hasComposerTopChrome: boolean
  hasGoalCardContent: boolean
  hasOperationalComposerBanners: boolean
  isDraggingFiles: boolean
  isIndividualTaskContext: boolean
  isNewConversationDraft: boolean
  isVoiceRecording: boolean
  noModelNotice: ReturnType<typeof resolveCodevalancheStudioComposerNoModelNotice>
  projectPickerOpen: boolean
  projectPickerQuery: string
  projectPickerWorkspaces: CodevalancheStudioChatPanelProps["workspaces"]
  projectSwitchStatus: ReturnType<typeof describeCodevalancheStudioProjectSwitch>
  queueBanner: ReturnType<typeof buildCodevalancheStudioComposerBannerStack>[number] | undefined
  retainedContextOccupancy: NonNullable<CodevalancheStudioChatPanelProps["contextOccupancySnapshot"]>["occupancy"] | null
  runPlanHudView: ReturnType<typeof buildCodevalancheStudioRunPlanHud>
  conversationTasks?: CodevalancheConversationTaskList | null
  selectedChatModelBaseEffortLevels: ReturnType<typeof getChatModelAvailableIntelligence>
  selectedChatModelEffortLevels: ReturnType<typeof getChatModelAvailableIntelligence>
  selectedChatModelPolicyOption: ReturnType<typeof toCodevalancheChatModelPolicyOption> | null
  selectedModelReason: ReturnType<typeof resolveCodevalancheStudioModelSelection>["reason"]
  selectedPermissionHarnessId?: string | null
  selectedProjectLabel: string
  setComposerTriggerMenu: Dispatch<SetStateAction<StudioComposerReferenceTrigger | null>>
  setFastModeEnabledBindingKey: Dispatch<SetStateAction<string | null>>
  setIsDraggingFiles: Dispatch<SetStateAction<boolean>>
  setIsVoiceRecording: Dispatch<SetStateAction<boolean>>
  setProjectPickerQuery: Dispatch<SetStateAction<string>>
  setSlashCommandActiveIndex: Dispatch<SetStateAction<number>>
  showProjectPicker: boolean
  slashCommandActiveIndex: number
  slashCommandMenuOpen: boolean
  slashCommandMenuRef: RefObject<HTMLDivElement | null>
  slashCommandOptions: CodevalancheStudioHarnessSlashCommand[]
  slashCommandsDisabledReason: string | null
  slashCommandNotice: string | null
  slashMenuCommands: CodevalancheStudioHarnessSlashCommand[]
  studioTranslator: ReturnType<typeof useCodevalancheStudioLocalization>["translator"]
  sendVoiceModeUtterance: ComponentProps<typeof CodevalancheStudioComposerVoiceControls>["sendVoiceModeUtterance"]
  tasksHomeWorkspace: ReturnType<typeof resolveTasksHomeWorkspace>
  voiceDictation: ReturnType<typeof useCodevalancheComposerVoiceDictation>
  voiceFinishRef: RefObject<(() => Promise<CodevalancheVoiceFinishOutcome>) | null>
  voiceModeOwnerId: string
  voiceModeReplyRef: RefObject<{ replyId: string; text: string; complete: boolean } | null>
}

// Draft edits do not affect the project heading or the run notices. Context
// updates still reach each consumer, including language and coordinator changes.
const ComposerStartPage = memo(function ComposerStartPage({ selectedProjectLabel, brief }: {
  selectedProjectLabel: string | null
  brief?: string
}) {
  useCodevalancheStudioLocalization()
  const projectPlaceholder = "\uE000project\uE001"
  const [headingBeforeProject, headingAfterProject] = studioT("studio.core.startANewTaskIn", { project: projectPlaceholder }).split(projectPlaceholder)
  return (
    <div data-testid="codevalanche-start-page-hero" data-studio-new-task-start="" className="no-scrollbar my-auto flex min-h-0 w-full flex-col overflow-y-auto py-6">
      <div className="relative mx-auto mb-8 flex w-full max-w-2xl flex-col items-center justify-center gap-4 text-[var(--cv-fg)]">
        <img src="/codevalanche-mark-light.svg" alt="Codevalanche" className="h-12 w-12 dark:hidden" />
        <img src="/codevalanche-mark.svg" alt="Codevalanche" className="hidden h-12 w-12 dark:block" />
        <h2 className="w-full px-4 text-center font-normal leading-tight text-2xl sm:text-3xl">
          {selectedProjectLabel !== null
            ? <>{headingBeforeProject}{selectedProjectLabel}{headingAfterProject}</>
            : studioT("studio.core.startANewTaskInCodevalanche")}
        </h2>
        {/* The project's brief, on its first empty state only (owner, 11 Oct 2026). */}
        {brief !== undefined ? (
          <div data-testid="codevalanche-project-intake-brief" className="w-full max-w-xl rounded-cv-panel border border-[var(--cv-border-subtle)] px-4 py-3 text-start">
            <p className="text-platform-caption font-semibold text-[var(--cv-fg-muted)]">{studioT("studio.core.initialBrief")}</p>
            <p className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap text-platform-caption text-[var(--cv-fg-secondary)]">{brief}</p>
          </div>
        ) : null}
      </div>
    </div>
  )
})

const ComposerRunNotices = memo(function ComposerRunNotices(input: Pick<Props["input"], "conversationId" | "isRunningAgent">) {
  return (
    <>
      <CodevalancheStudioPanelBoundary name="agent-bands" resetKey={input.conversationId}>
        <CodevalancheStudioAgentBands conversationId={input.conversationId} currentRunActive={input.isRunningAgent} className={CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS} />
      </CodevalancheStudioPanelBoundary>
      <CodevalancheStudioPanelBoundary name="coordinator-finished" resetKey={input.conversationId}>
        <CodevalancheStudioCoordinatorFinishedBar conversationId={input.conversationId} className={CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS} />
      </CodevalancheStudioPanelBoundary>
    </>
  )
})

function useComposerTextInsertion(input: Props["input"], focusComposerAt: Props["referenceActions"]["focusComposerAt"], disabled: boolean) {
  const reads = useRef(new Map<string, symbol>())
  const subject = input.composerDraftStorageSubject
  const workspaceId = input.selectedWorkspace?.id
  // The textarea can survive navigation, including a round trip to the same draft.
  useLayoutEffect(() => {
    const pending = reads.current
    return () => pending.clear()
  }, [workspaceId, input.conversationId, subject?.tenantId, subject?.userId, disabled, input.isSubmittingPrompt])
  useLayoutEffect(() => {
    for (const id of reads.current.keys()) {
      if (!input.pendingAttachments.some(item => item.localId === id)) reads.current.delete(id)
    }
  }, [input.pendingAttachments])

  function appendText(droppedText: string, localId?: string) {
    const currentPrompt = input.chatInputRef.current?.value ?? input.agentPrompt
    const merged = buildStudioLargePasteRecoveryPrompt(currentPrompt, droppedText)
    input.onChangeAgentPrompt(merged)
    if (localId !== undefined) input.onRemoveAttachment(localId)
    focusComposerAt(merged.length)
  }

  async function showPastedAttachmentInTextField(attachment: Props["input"]["pendingAttachments"][number]) {
    const { localId } = attachment
    if (disabled || reads.current.has(localId)) return
    const request = Symbol()
    reads.current.set(localId, request)
    const text = await readStudioComposerPastedAttachmentText({ attachment, workspaceId })
    if (reads.current.get(localId) !== request) return
    reads.current.delete(localId)
    if (text !== null) appendText(text, localId)
  }
  return { appendText, showPastedAttachmentInTextField }
}

export function CodevalancheStudioChatComposerView(input_: Props) {
  const { registerSlot: blockingSlotRef } = useAgentChatBlockingSlot()
  const coordinatorSurface = useCodevalancheStudioCoordinator()
  const coordinatorRole = useCodevalancheStudioCoordinatorConversationRole({ conversationId: input_.input.conversationId, workspaceId: input_.input.selectedWorkspace?.id })
  const { isolatedPreview } = input_
  const {
    input, attachmentPreviewState, projectContextOwner, referenceActions, submitActions,
    activeSlashCommandDescendant, attachmentPreviewZoomPercent, canQueuePrompt, canSubmitPrompt,
    composerAttachmentAffordance, composerBannerStack, composerFooterLayout, composerFormRef, composerReadOnlyReason,
    composerReferenceBlockingNotice, composerReferenceEntries, composerReferencesDeliverable: _composerReferencesDeliverable, composerTextareaDisabled, composerTriggerMenu,
    dismissedComposerTriggerTokenRef: _dismissedComposerTriggerTokenRef, fastModeAvailability, fastModeBindingKey, fastModeEnabled, fileInputRef,
    filteredProjectWorkspaces, folderInputRef, followUpNotice, hasComposerBannerStack,
    hasComposerTopChrome, hasGoalCardContent, hasOperationalComposerBanners, isDraggingFiles,
    isIndividualTaskContext, isNewConversationDraft: isDraftConversation, isVoiceRecording,
    noModelNotice, projectPickerOpen, projectPickerQuery, projectPickerWorkspaces, projectSwitchStatus,
    queueBanner, retainedContextOccupancy, runPlanHudView, conversationTasks, selectedChatModelBaseEffortLevels,
    selectedChatModelEffortLevels, selectedChatModelPolicyOption, selectedModelReason,
    selectedPermissionHarnessId = input.selectedChatRunModelChoice?.harnessId ?? input.selectedChatModel?.modelChoice?.harnessId ?? null,
    selectedProjectLabel, setComposerTriggerMenu: _setComposerTriggerMenu, setFastModeEnabledBindingKey, setIsDraggingFiles, setIsVoiceRecording, setProjectPickerQuery, setSlashCommandActiveIndex, showProjectPicker,
    slashCommandActiveIndex, slashCommandMenuOpen, slashCommandMenuRef, slashCommandOptions,
    slashCommandsDisabledReason, slashCommandNotice, slashMenuCommands, studioTranslator, sendVoiceModeUtterance, tasksHomeWorkspace,
    voiceDictation, voiceFinishRef, voiceModeOwnerId, voiceModeReplyRef,
  } = input_
  // P09: the run status the composer reacts to is the engine's verdict, through the one display rule.
  const runDisplayStatus = readCodevalancheAgentStudioDisplayStatus(input.desktopAgentProjection) ?? null
  const githubProjection = input.desktopAgentProjection
  const githubCompletedRun = githubProjection?.runId ? { id: githubProjection.runId, status: githubProjection.status,
    githubTaskSource: githubProjection.githubTaskSource, summary: githubProjection.assistantMessage ?? githubProjection.summary } : input.latestRun
  const conversationLinks = useCodevalancheComposerConversationLinks(`${input.selectedWorkspace?.id}:${input.conversationId}`)
  const githubTask = useGithubTaskComposer({ subject: isolatedPreview ? undefined : input.composerDraftStorageSubject, workspaceId: isolatedPreview ? null : input.selectedWorkspace?.id ?? null, conversationId: input.conversationId,
    restricted: isIndividualTaskContext || !!projectContextOwner.pendingFolderPath || projectContextOwner.additionalFolderPaths.length > 0,
    prompt: input.agentPrompt, currentPrompt: () => input.chatInputRef.current?.value ?? input.agentPrompt, onChange: input.onChangeAgentPrompt })
  // Hands-free on a new conversation: the chat shows instead of the start page (layout only).
  const voiceShowsChat = useCodevalancheVoiceModeShowsChat(voiceModeOwnerId)
  // A project's task (worker) agent panel: any conversation under a Coordinator other than the Coordinator's own.
  // There the voice conversation is not offered, only dictation (Maintainer, 13 Nov 2026).
  const isProjectTaskPanel = !!coordinatorSurface && !!input.conversationId && input.conversationId !== coordinatorSurface.conversationId
  const isNewConversationDraft = isDraftConversation && !voiceShowsChat
  const { previewAttachment, attachmentPreviewZoom, openAttachmentPreview, closeAttachmentPreview, adjustAttachmentPreviewZoom } = attachmentPreviewState
  const { isCreatingContextWorkspace, contextWorkspaceError, handleAdoptFolder, handleCreateContextWorkspace, additionalFolderPaths, removeAdditionalFolder, environmentSelection, setEnvironmentSelection, setAdditionalFolderPaths, setContextWorkspaceError } = projectContextOwner
  // The native plan verifies folders before choosing a transport. No manual adapter
  // can authorize a different checkout here. Team assignments have their own owner.
  const manualTask = !isolatedPreview && !coordinatorSurface && (isDraftConversation || !coordinatorRole)
  const needsFolder = manualTask && !!environmentSelection
  const {
    handleProjectPickerOpenChange, selectComposerWorkspace, selectComposerIndividualTask,
    setSlashCommandTriggerFromTextarea, dismissComposerTriggerMenu, dismissSlashCommandMenu, focusComposerAt,
    insertComposerTrigger: _insertComposerTrigger, openSlashCommandMenuFromAddMenu, applyComposerReferencePick,
    removeComposerReference, executeSlashCommand,
  } = referenceActions
  const { chooseNewTaskFolder, pickNewTaskFolder } = createNewTaskFolderActions({
    isIndividualTaskContext, rootDir: input.selectedWorkspace?.rootDir,
    handleProjectPickerOpenChange, setAdditionalFolderPaths,
    selectComposerIndividualTask, setContextWorkspaceError,
  })
  // One place picker, on the shelf; the start page's title only names the place.
  const projectContextPicker = () => (
    <CodevalancheStudioChatProjectContextPicker
      presentation="shelf"
      compact={false}
      open={projectPickerOpen}
      query={projectPickerQuery}
      workspaces={projectPickerWorkspaces}
      filteredWorkspaces={filteredProjectWorkspaces}
      selectedWorkspaceId={input.selectedWorkspace?.id || null}
      selectedProjectLabel={selectedProjectLabel}
      additionalFolderPaths={additionalFolderPaths}
      individualTaskSelected={isIndividualTaskContext}
      tasksHomeWorkspaceId={tasksHomeWorkspace?.id || null}
      isCreatingContextWorkspace={isCreatingContextWorkspace}
      contextWorkspaceError={contextWorkspaceError}
      contextWorkspaceStatus={projectSwitchStatus ? translateCodevalancheStudioMessage(projectSwitchStatus, studioTranslator) : null} // Lot G — G1 (UI-14)
      onOpenChange={handleProjectPickerOpenChange}
      onQueryChange={setProjectPickerQuery}
      onSelectWorkspace={selectComposerWorkspace}
      onSelectIndividualTask={() => { if (isIndividualTaskContext) setAdditionalFolderPaths([]); else void selectComposerIndividualTask() }}
      onCreateContextWorkspace={async (mode) => {
        await handleCreateContextWorkspace(mode)
      }}
      onAdoptFolder={handleAdoptFolder}
      onChooseTaskFolder={isNewConversationDraft ? (folderPath) => void chooseNewTaskFolder(folderPath) : undefined}
      onPickTaskFolder={isNewConversationDraft ? pickNewTaskFolder : undefined}
    />
  )
  const {
    prepareComposerFormSubmit, handleComposerFormSubmit, handleComposerKeyDown, handlePasteAttachment,
    handleSelectCheckout, ingestComposerLargeText, openComposerAttachmentPicker,
    syncAgentPromptFromTextarea, stopOrRedirect,
  } = submitActions
  const waitingForTask = githubTask.reading || !!githubTask.existing
  function prepareSend(event: FormEvent<HTMLFormElement>) {
    if (waitingForTask || (githubTask.task && githubTask.blocked()) || githubTask.importInput(input.chatInputRef.current?.value ?? input.agentPrompt)) {
      event.preventDefault()
      return
    }
    const textarea = input.chatInputRef.current
    const linkedPrompt = conversationLinks.take(textarea?.value ?? input.agentPrompt)
    if (textarea && linkedPrompt !== textarea.value) { textarea.value = linkedPrompt; input.onChangeAgentPrompt(linkedPrompt) }
    const prepared = prepareComposerFormSubmit?.(event, githubTask.task?.context)
    // An older deferred draft can carry its own one-shot checkout.
    const pending = prepared?.context.executionContext?.environment
    if (manualTask && pending) {
      event.preventDefault()
      setEnvironmentSelection(pending)
      return
    }
    return prepared
  }
  useLayoutEffect(() => guardWebKitComposerClick(composerFormRef.current),
    [composerFormRef, input.selectedWorkspace?.id, input.conversationId, input.selectedChatModelId])
  // Imported tasks must wait for acceptance before releasing their stored context.
  const submitHere = isolatedPreview || !prepareComposerFormSubmit ? handleComposerFormSubmit
    : !githubTask.task && input.onRunAgentLoop.forForm ? input.onRunAgentLoop.forForm(prepareSend)
    : (event: FormEvent<HTMLFormElement>) => {
        const prepared = prepareSend(event)
        if (!prepared) return
        const context = githubTask.task?.context
        event.preventDefault()
        const submitted = githubTask.task && githubTask.task.target.kind !== "pr"
          ? githubTask.send(async onTaskAdmitted => input.onRunAgentLoop(event, prepared.fastMode, {
              ...prepared.context, onTaskAdmitted,
              onConversationMaterialized: materialized => {
                onTaskAdmitted?.(`${materialized.workspaceId}:${materialized.toConversationId}`)
                prepared.context.onConversationMaterialized?.(materialized)
              },
            }))
          : input.onRunAgentLoop(event, prepared.fastMode, prepared.context)
        void Promise.resolve(submitted).then(outcome => githubTask.submitted(context, outcome)).catch(() => githubTask.submitted(context, "refused"))
      }
  const { appendText, showPastedAttachmentInTextField } = useComposerTextInsertion(input, focusComposerAt, composerTextareaDisabled)
  // Several PCs, part 6: "Run on" another PC (or Automatic) for a NEW
  // conversation's first message. Attachments and an imported task stay on
  // this PC; Automatic choosing this PC sends here as usual.
  const runOnChoice = useCodevalancheStudioRunOn()
  const submitForm = useCodevalancheStudioRunOnSubmit({
    submitHere,
    canRunElsewhere: !isolatedPreview && isNewConversationDraft && !githubTask.task && input.pendingAttachments.length === 0,
    readText: () => input.chatInputRef.current?.value ?? input.agentPrompt,
    projectRoot: input.selectedWorkspace?.rootDir ?? "",
    modelId: input.selectedChatModel?.id ?? "",
    onSentElsewhere: () => input.onChangeAgentPrompt(""),
  })

  return (
    <>
        {/* Center the new task heading above the bottom-aligned notices and editor. */}
        <div className={isNewConversationDraft ? "flex min-h-0 w-full flex-1 flex-col" : "contents"}>
          {isNewConversationDraft ? (
            <ComposerStartPage
              selectedProjectLabel={input.selectedWorkspace && !isIndividualTaskContext ? selectedProjectLabel : null}
              brief={input.showInitialBrief ? input.intakeReport?.brief.value : undefined}
            />
          ) : null}
        {hasComposerBannerStack ? (
          <CodevalancheStudioPanelBoundary name="composer-notices" resetKey={input.conversationId}>
            <CodevalancheStudioComposerBannerStack
              input={input}
              composerBannerStack={composerBannerStack}
              hasGoalCardContent={hasGoalCardContent}
              hasOperationalComposerBanners={hasOperationalComposerBanners}
              runPlanHudView={runPlanHudView}
              queueBanner={queueBanner}
              conversationTasks={conversationTasks}
              CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS={CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS}
            />
          </CodevalancheStudioPanelBoundary>
        ) : null}

        {/* The timeline portals pending questions and approvals here. Let long commands scroll,
            reserving 19rem for the decision controls, editor and a few lines of conversation. */}
        <div
          ref={blockingSlotRef}
          data-codevalanche-composer-blocking-slot="true"
          className={`${CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS} relative z-20 shrink-0 space-y-2 pb-2 empty:hidden [&_.cv-decision-code]:max-h-[max(20dvh,100dvh_-_19rem)] [&_.cv-decision-code]:overflow-y-auto`}
        />
        {/* Hands-free voice mode's dock, centred just above the composer (owner, 23 Oct 2026); the voice controls portal into it. */}
        <div data-codevalanche-composer-voice-dock-slot="true" className={`${CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS} shrink-0 empty:hidden`} />

        <ComposerRunNotices conversationId={input.conversationId} isRunningAgent={input.isRunningAgent} />
        {noModelNotice === "connect" && coordinatorSurface && coordinatorSurface.conversationId === input.conversationId
          ? <CodevalancheStudioCoordinatorNoAi className={CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS} /> : null}
        <div className={`${CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS} shrink-0 pe-8 empty:hidden`}>
            {selectedModelReason && !composerReadOnlyReason && !input.chatModelsLoadFailed && input.chatModelsStatus !== "loading" && selectedModelReason.message.key !== "studio.composer.modelReason.notInCatalog" ? (
              <CodevalancheStudioComposerModelNotice
                reason={studioT(selectedModelReason.message.key, selectedModelReason.message.values)}
                detail={selectedModelReason.detail}
                onOpenSettings={selectedModelReason.fix === null ? null : () => {
                  window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT, {
                    detail: { section: selectedModelReason.fix },
                  }))
                }}
              />
            ) : null}
            {noModelNotice === "connect" && !(coordinatorSurface && coordinatorSurface.conversationId === input.conversationId) ? (
              <CodevalancheStudioComposerModelNotice
                testId="studio-composer-no-model-notice"
                reason={studioT("studio.composer.noModel.notice")}
                detail={null}
                actionLabel={studioT("studio.onboarding.connectAi")}
                onOpenSettings={() => {
                  window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_OPEN_SETUP_GUIDE_EVENT, {
                    detail: { slideId: "models" },
                  }))
                }}
              />
            ) : null}
        </div>
        <CodevalancheStudioComposerForm isNewConversationDraft={isNewConversationDraft} hasComposerTopChrome={hasComposerTopChrome} id={isolatedPreview?.formId ?? "codevalanche-agent-composer"}
          ref={composerFormRef}
          data-composer-footer-layout={composerFooterLayout}
          onPasteCapture={isolatedPreview ? undefined : event => { conversationLinks.onPaste(event); if (!event.defaultPrevented) githubTask.onPaste(event) }}
          onKeyDownCapture={isolatedPreview ? undefined : githubTask.onKeyDown}
          onSubmit={needsFolder ? event => event.preventDefault() : submitForm}
        >
          {/*
            THE COMPANION. Absolutely positioned above this form's top edge, on
            the right so it never collides with the project shelf on the left,
            and occupying no flow space at all — turning it off in Settings
            cannot move the composer by a pixel. It renders itself only after
            reading the preference, and it can only READ the run.
          */}
          {!(
            isolatedPreview
            || input.desktopAgentProjection?.pendingApproval
            || input.desktopAgentProjection?.pendingRemoteApproval
            || input.desktopAgentProjection?.pendingUserQuestion?.status === "waiting"
            || input.desktopAgentProjection?.planProposal
            || input.desktopAgentProjection?.budget?.exhausted
            || runDisplayStatus === "interrupted"
            || runDisplayStatus === "failed"
            || hasComposerBannerStack
            || input.usageLimitWarning?.severity === "reached"
            || Boolean(input.attachmentCapabilityNotice)
            || Boolean(input.attachmentFeedback)
          ) ? (
            <CodevalancheStudioCompanionMount
              isRunningAgent={input.isRunningAgent}
              projectionStatus={runDisplayStatus}
              hasPendingApproval={false}
            />
          ) : null}
          {/* Folders added for the NEXT turn, editable like the draft they belong
              to, with a run live too (owner, 11 Oct 2026): the running turn keeps
              the folders it started with; Claude Code reads these as --add-dir
              when the next turn resumes, Codex in that turn's workspace roots. */}
          {additionalFolderPaths.length > 0 ? (
            <div className="mx-auto mb-2 flex w-full max-w-2xl flex-wrap gap-2 px-4" data-testid="composer-additional-folders">
              {additionalFolderPaths.map((folderPath) => (
                <InlineChip key={folderPath} fill="soft" standalone icon={null} title={folderPath} label={folderPath.split(/[\\/]/u).filter(Boolean).at(-1) ?? folderPath}>
                  <Button variant="unstyled" size="unstyled" type="button" disabled={composerTextareaDisabled} onClick={() => removeAdditionalFolder(folderPath)} aria-label={`${studioT("studio.core.removeReference")} ${folderPath}`} className="ms-1 rounded-full px-1 text-[var(--cv-fg-muted)] hover:text-[var(--cv-fg)]"><X size="sm" /></Button>
                </InlineChip>
              ))}
            </div>
          ) : null}
          {/*
            THE PROJECT SHELF. Where a run will land is a decision the user makes
            BEFORE writing, so it reads as a labelled tab tucked behind the top
            edge of the writing surface rather than as one more chip in the run
            bar below, where it competed with model and permission controls.
            Inset horizontally and pulled down under the composer, so the
            composer's own top edge overlaps it — the stacked-card look.
          */}
          {showProjectPicker && contextWorkspaceError && !projectPickerOpen ? (
            <Banner tone="danger" data-testid="codevalanche-composer-project-error" className="mx-3 mb-2"
              onDismiss={() => setContextWorkspaceError(null)} dismissLabel={studioT("studio.core.dismiss")}>{contextWorkspaceError}</Banner>
          ) : null}
          {input.attachmentCapabilityNotice === "localModelCannotSeeImages" ? (
            <div className="mb-2">
              <Banner
                tone="warning"
                data-testid="attachment-capability-notice"
                actionPlacement="end"
                action={!isolatedPreview ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="attachment-switch-model"
                    onClick={() => input.onSetChatModelPickerOpen(true)}
                  >
                    {studioT("studio.favorites.allModels")}
                  </Button>
                ) : undefined}
                onDismiss={input.onDismissAttachmentCapabilityNotice}
                dismissLabel={studioT("studio.core.dismissAttachmentMessage")}
              >
                {studioT("studio.core.attachmentLocalModelCannotSeeImages")}
              </Banner>
            </div>
          ) : null}
          {input.attachmentFeedback ? (
            <div className="mb-2">
              <Banner
                tone="warning"
                data-testid="attachment-feedback-notice"
                onDismiss={input.onDismissAttachmentFeedback}
                dismissLabel={studioT("studio.core.dismissAttachmentMessage")}
              >
                {input.attachmentFeedback}
              </Banner>
            </div>
          ) : null}
          {needsFolder && environmentSelection ? (
            <ManualCheckoutRecovery selection={environmentSelection} root={input.selectedWorkspace?.rootDir}
              onConfirm={projectContextOwner.confirmProjectFolder} />
          ) : null}
          {showProjectPicker ? (
            <CodevalancheStudioNewTaskPlace>
              <CodevalancheStudioComposerEnvironmentPicker
                showComputer={isNewConversationDraft && !runOnChoice.available}
                environmentSelection={environmentSelection}
                onSelectEnvironment={manualTask ? undefined : setEnvironmentSelection}
                workspaceId={input.selectedWorkspace?.id ?? null}
                workspaceRootDir={input.selectedWorkspace?.rootDir ?? null}
                isGitRepository={input.selectedWorkspace?.gitInitialized === true}
                onSelectCheckout={handleSelectCheckout}
              />
              {isNewConversationDraft ? <CodevalancheStudioRunOnPicker /> : null}
              {projectContextPicker()}
            </CodevalancheStudioNewTaskPlace>
          ) : null}
          <CodevalancheStudioComposerSurface isNewConversationDraft={isNewConversationDraft} isDraggingFiles={isDraggingFiles} onDragEnter={(event) => {
              if (Array.from(event.dataTransfer.items).some((item) => item.kind === "file")) {
                setIsDraggingFiles(true)
              }
            }}
onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setIsDraggingFiles(false)
              }
            }}
onDragOver={(event) => {
              if (Array.from(event.dataTransfer.items).some((item) => item.kind === "file")) {
                event.preventDefault()
                return
              }
              // Text has to be ALLOWED here too, or the drop event never fires
              // anywhere in the composer except the textarea itself and a
              // dropped log can never reach the paste model.
              if (Array.from(event.dataTransfer.types).includes("text/plain")) {
                event.preventDefault()
              }
            }}
onDrop={(event) => {
              setIsDraggingFiles(false)
              const files = Array.from(event.dataTransfer.files)
              // During a run too (owner, 7 Oct 2026): a dropped file or text
              // joins the message sent next, exactly as when nothing runs.
              if (files.length > 0) {
                event.preventDefault()
                input.onAddAttachmentFiles(files)
                return
              }
              const droppedText = event.dataTransfer.getData("text/plain")
              if (!droppedText) return
              // Same door as paste: a dropped 5000-line log becomes the same
              // collapsed card, not a wall of inline text.
              if (ingestComposerLargeText(droppedText, () => event.preventDefault())) return
              // Small text dropped ON the textarea is inserted natively at the
              // drop caret - leave that alone. Dropped anywhere else in the
              // composer there is no native insertion point, so it would be
              // silently swallowed; append it through the same recovery merge
              // the large-paste path uses.
              if (event.target === input.chatInputRef.current) return
              event.preventDefault()
              appendText(droppedText)
            }}>

            {slashCommandMenuOpen ? (
              <CodevalancheStudioSlashCommandMenu
                onDismiss={dismissSlashCommandMenu}
                notice={slashCommandNotice}
                harnessLabel={input.followUpHarnessLabel}
                id={isolatedPreview?.slashMenuId ?? CODEVALANCHE_STUDIO_SLASH_COMMAND_MENU_ID}
                menuRef={slashCommandMenuRef}
                commands={slashCommandOptions}
                activeIndex={slashCommandActiveIndex}
                onActiveIndexChange={setSlashCommandActiveIndex}
                onSelectCommand={executeSlashCommand}
              />
            ) : null}
            {composerTriggerMenu ? (
              <CodevalancheStudioComposerReferenceMenu
                trigger={composerTriggerMenu}
                attachments={input.pendingAttachments}
                onPick={(attachment) => {
                  applyComposerReferencePick({
                    trigger: composerTriggerMenu,
                    label: attachment.fileName,
                    reference: {
                      kind: "attachment",
                      // The composer knows attachments by their local id; the
                      // server id is assigned on upload and resolved at submit.
                      attachmentId: attachment.localId,
                      fileName: attachment.fileName,
                    },
                  })
                }}
                onDismiss={dismissComposerTriggerMenu}
              />
            ) : null}
            <CodevalancheStudioComposerReferenceChips
              references={composerReferenceEntries}
              notice={composerReferenceBlockingNotice}
              disabled={composerTextareaDisabled}
              onRemoveReference={removeComposerReference}
            />
            {input.composerAnnotationChips}
            <CodevalancheStudioChatPendingAttachments
              attachments={input.pendingAttachments}
              attachmentFeedback={null}
              attachmentCapabilityNotice={null}
              onPreviewAttachment={openAttachmentPreview}
              onRemoveAttachment={input.onRemoveAttachment}
              onShowAttachmentInTextField={(attachment) => void showPastedAttachmentInTextField(attachment)}
              showInTextFieldDisabled={composerTextareaDisabled}
              onDismissAttachmentFeedback={input.onDismissAttachmentFeedback}
              onDismissAttachmentCapabilityNotice={input.onDismissAttachmentCapabilityNotice}
            />
            {/* Keep the read-only reason visible even when the editor already has text. */}
            {composerReadOnlyReason ? (
              <p
                role="status"
                data-testid="codevalanche-composer-read-only-notice"
                className="px-1 pb-1 text-platform-caption text-[var(--cv-fg-secondary)]"
              >
                {composerReadOnlyReason}
              </p>
            ) : null}
            <CodevalancheStudioPanelBoundary name="conversation-links" resetKey={input.conversationId}><CodevalancheComposerConversationLinks links={conversationLinks.links} onRemove={conversationLinks.remove} /></CodevalancheStudioPanelBoundary>
            <CodevalancheStudioPanelBoundary name="github-task" resetKey={githubCompletedRun?.id ?? input.conversationId}>
              <CodevalancheGithubTaskCard key={`${input.selectedWorkspace?.id}:${input.conversationId}:${githubCompletedRun?.id ?? ""}`}
                workspaceId={input.selectedWorkspace?.id ?? null} task={githubTask.task} reading={githubTask.reading}
                project={input.selectedWorkspace?.name} existing={githubTask.existing} onRefresh={githubTask.importInput}
                notice={githubTask.notice} onRemove={githubTask.remove} completedRun={input.isRunningAgent ? null : githubCompletedRun} />
            </CodevalancheStudioPanelBoundary>
            <CodevalancheStudioComposerEditorRow {...{
              input, activeSlashCommandDescendant, canQueuePrompt: canQueuePrompt && !needsFolder,
              canSubmitPrompt: canSubmitPrompt && !needsFolder, omitUnavailableActions: needsFolder,
              composerReadOnlyReason, composerTextareaDisabled, followUpNotice, handleComposerKeyDown, handlePasteAttachment,
              isNewConversationDraft: isDraftConversation,
              setSlashCommandTriggerFromTextarea, slashCommandMenuOpen, slashMenuCommands, syncAgentPromptFromTextarea, stopOrRedirect,
              voiceModeOwnerId: !isolatedPreview || isolatedPreview.voiceSurface ? voiceModeOwnerId : null,
              slashMenuId: isolatedPreview?.slashMenuId,
            }} />

          </CodevalancheStudioComposerSurface>
          {/*
            The run bar, OUTSIDE the composer box. Everything that configures a
            run rather than edits the draft lives here: what the run may touch
            on the left, what will answer it on the right. The insets match the
            composer's own padding so this bar reads as one column with it —
            "+" under the text, the context ring under the send button.
          */}
          <div
            data-testid="codevalanche-composer-run-context-row"
            // Symmetric `px`, not the `-end` variant. That token adds 2px on the
            // trailing side to optically balance the SEND button, whose glyph
            // sits off-centre in its box; this row ends in a chip that carries
            // its own padding, so the bump only made the run context read 12px
            // in from the left and 14px in from the right (owner 2026-08-30).
            className="cv-composer-context-row mt-2 flex w-full min-w-0 items-center justify-between gap-2 px-[var(--codevalanche-density-composer-editor-padding-x)]"
          >
            {/* ONE ROW at every width (owner, 7 Oct 2026: "Full access" fell under
                the + on a narrow panel). Nothing wraps: the model name truncates,
                and at the narrow bucket the permission chip is its icon alone.

                "+", the microphone and the permission chip, in that order (owner,
                9 Oct 2026). No `min-w-0` on this group: its floor is its own
                buttons, so when the bar is short the model name gives way
                instead of these controls sliding under one another or under
                the model picker (with `min-w-0` the group shrank below its
                buttons and the permission chip overlapped the model picker at
                <= 560px). Dictating changes only the microphone; hands-free
                voice mode takes the bar while it runs; see
                `.cv-composer-voice-slot` in studio-presentation.css. */}
            <div className="cv-composer-run-controls flex flex-nowrap items-center gap-[var(--codevalanche-density-control-gap)]">
              <CodevalancheStudioPanelBoundary name="add-menu" resetKey={input.conversationId}>
                <CodevalancheStudioComposerAddMenu
                  projectActions={!isolatedPreview && !isVoiceRecording && input.selectedWorkspace ? {
                    scope: JSON.stringify([input.composerDraftStorageSubject?.tenantId, input.composerDraftStorageSubject?.userId,
                      input.selectedWorkspace.id, input.selectedWorkspace.rootDir, input.conversationId]),
                    workspaceId: input.selectedWorkspace.id,
                    name: input.selectedWorkspace.name, editor: input.chatInputRef, change: input.onChangeAgentPrompt,
                    focus: focusComposerAt, latestId: !input.isRunningAgent ? githubCompletedRun?.id : null,
                    form: !composerReadOnlyReason && !input.isRunningAgent && !input.isSubmittingPrompt && !input.agentPrompt &&
                      !input.composerReferences.length && !input.pendingAttachments.length && !input.queuedPrompts.length &&
                      !input.activeGoal && !githubTask.task && !waitingForTask ? composerFormRef : undefined,
                  } : undefined}
                  plugins={!isolatedPreview && input.selectedWorkspace && (selectedPermissionHarnessId === "codex" || selectedPermissionHarnessId === "claude-code")
                    ? { workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId ?? null, harness: selectedPermissionHarnessId,
                      onSelect: reference => {
                        const draft = input.chatInputRef.current?.value ?? input.agentPrompt
                        const next = draft + (draft && !/\s$/u.test(draft) ? " " : "") + reference
                        input.onChangeAgentPrompt(next)
                        focusComposerAt(next.length)
                      } }
                    : undefined}
                  fileInputRef={fileInputRef}
                  folderInputRef={folderInputRef}
                  disabled={!input.selectedWorkspace || composerReadOnlyReason !== null}
                  attachmentsDisabledReason={composerReadOnlyReason ?? composerAttachmentAffordance.disabledReason}
                  onOpenAttachmentPicker={openComposerAttachmentPicker}
                  onAddFolder={() => void handleCreateContextWorkspace("existing-folder")}
                  onAddAttachmentFiles={input.onAddAttachmentFiles}
                  onOpenSlashCommandMenu={openSlashCommandMenuFromAddMenu}
                  slashCommandsDisabledReason={slashCommandsDisabledReason}
                  side="top"
                />
              </CodevalancheStudioPanelBoundary>
              <CodevalancheStudioComposerVoiceControls {...{
                input, isVoiceRecording, sendVoiceModeUtterance, setIsVoiceRecording, voiceDictation,
                voiceFinishRef, voiceModeOwnerId, voiceModeReplyRef, voiceConversationOffered: !isProjectTaskPanel,
                capturePreview: isolatedPreview?.captureDictation,
                voicePreview: isolatedPreview?.voiceSurface,
              }} />
              {/* Maintainer, 8 Dec 2026 ("like in Claude"): the Coordinator and the agents it starts have no level chip; the
                  project runs them at its own level (missions.rs). A chat the owner opened in the project keeps it. */}
              {coordinatorRole ? null : <CodevalancheStudioNativePermissionPicker
                side="top"
                compact={composerFooterLayout === "narrow"}
                harnessId={selectedPermissionHarnessId}
                catalog={input.nativePermissionCatalog}
                discoveryStatus={input.nativePermissionDiscoveryStatus}
                policyReady={input.nativePermissionPolicyReady}
                vocabulary={input.nativePermissionVocabulary}
                preferredProfileId={input.nativePermissionPreferredProfileId}
                value={input.nativePermission}
                reportedMode={input.desktopAgentProjection?.harnessPermissionMode ?? null}
                hasPendingSelection={input.nativePermissionHasPendingSelection}
                harnessModeScope={input.selectedWorkspace && !isolatedPreview ? {
                  workspaceId: input.selectedWorkspace.id,
                  workspaceRoot: input.selectedWorkspace.rootDir,
                  modelId: input.selectedChatModel?.id ?? null,
                  connectionId: input.selectedChatModel?.modelChoice?.connectionId ?? null,
                } : null}
                // Owner, 11 Oct 2026: never locked while the agent works, as in Claude Code and Codex.
                onChange={input.onSelectNativePermission}
                onRetry={input.onRetryNativePermissionDiscovery}
              />}
            </div>
            {isolatedPreview ? isolatedPreview.modelControls : <CodevalancheStudioComposerModelControls
              side="top"
              input={input}
              modelPickerNotice={selectedModelReason?.message.key === "studio.composer.modelReason.notInCatalog" && !input.chatModelsLoadFailed && (input.chatModelsStatus === "live" || input.chatModelsStatus === "mixed") ? studioT(selectedModelReason.message.key, selectedModelReason.message.values) : null}
              selectedChatModelEffortLevels={selectedChatModelEffortLevels}
              selectedChatModelBaseEffortLevels={selectedChatModelBaseEffortLevels}
              selectedChatModelPolicyOption={selectedChatModelPolicyOption}
              fastModeAvailability={fastModeAvailability}
              fastModeEnabled={fastModeEnabled}
              fastModeBindingKey={fastModeBindingKey}
              setFastModeEnabledBindingKey={setFastModeEnabledBindingKey}
              retainedContextOccupancy={retainedContextOccupancy}
              isNewConversationDraft={isDraftConversation}
              compaction={input_.compaction}
            />}
          </div>
          <CodevalancheStudioComposerLiveSettingNote note={input.liveSettingNote} />
        </CodevalancheStudioComposerForm>
        </div>
        {previewAttachment?.previewUrl ? (
          <CodevalancheStudioPanelBoundary name="attachment-preview" resetKey={previewAttachment.localId}>
            <CodevalancheStudioChatAttachmentPreviewDialog
              attachment={previewAttachment}
              zoom={attachmentPreviewZoom}
              zoomPercent={attachmentPreviewZoomPercent}
              onClose={closeAttachmentPreview}
              onAdjustZoom={adjustAttachmentPreviewZoom}
            />
          </CodevalancheStudioPanelBoundary>
        ) : null}
    </>
  )
}
