"use client"

import { useCallback, useEffect, useId, useRef, useState, type ComponentProps, type FormEvent, type KeyboardEvent } from "react"
import { Button } from "@/components/ui/button"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { vitrinaComposerCopy } from "@/lib/localization/codevalancheVitrinaCoverageCopy"
import { CodevalancheStudioChatComposerView } from "../../_components/CodevalancheStudioChatComposerView"
import { CodevalancheStudioQueuedMessageBubblesView } from "../../_components/CodevalancheStudioMidRunMessage"
import { useCodevalancheChatAttachmentPreviewState } from "../../_components/useCodevalancheChatAttachmentPreview"
import { useCodevalancheStudioComposerEditorLayout } from "../../_components/useCodevalancheStudioComposerEditorLayout"
import { useCodevalancheStudioComposerFooterLayout } from "../../_components/useCodevalancheStudioComposerFooterLayout"
import { buildCodevalancheStudioComposerFollowUpNotice } from "../../_components/codevalancheStudioComposerFollowUpNoticeModel"
import {
  detectCodevalancheStudioSlashCommandTrigger,
  filterCodevalancheStudioSlashCommands,
  moveCodevalancheStudioSlashCommandSelection,
  normalizeCodevalancheStudioHarnessSlashCommands,
  replaceCodevalancheStudioSlashCommandToken,
  type CodevalancheStudioHarnessSlashCommand,
  type CodevalancheStudioSlashCommandTrigger,
} from "../../_components/codevalancheStudioSlashCommands"
import {
  type CodevalancheStudioChatPendingAttachment,
  type CodevalancheStudioQueuedPrompt,
} from "../../_components/codevalancheStudioChatPanelShared"
import type { CodevalancheVoiceFinishOutcome } from "../../_components/codevalancheComposerVoiceModel"
import { CODEVALANCHE_VOICE_MODE_DEFAULT_PREFERENCES } from "../../_components/codevalancheVoiceModePreferences"
import {
  capturePreviewDictation,
  previewPause,
  PREVIEW_DEFAULT_MODEL,
  PREVIEW_FOLLOW_UP,
  PREVIEW_INITIAL_ATTACHMENTS,
  PREVIEW_INITIAL_PERMISSIONS,
  PREVIEW_PERMISSIONS,
  PREVIEW_WORKSPACE,
  useComposerPreviewVoice,
} from "./codevalancheComposerGalleryFixtures"
import { CodevalancheVitrinaComposerModelControls } from "./CodevalancheVitrinaComposerModelControls"

type ComposerProps = ComponentProps<typeof CodevalancheStudioChatComposerView>

function noop() {}

export function CodevalancheComposerGallery() {
  const { t, translator } = useCodevalancheStudioLocalization()
  const copy = vitrinaComposerCopy(translator.locale)
  const [generation, reset] = useState(0)
  return (
    <section id="composer-components" aria-labelledby="composer-components-heading" className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="composer-components-heading" className="text-platform-md font-semibold text-[var(--cv-fg)]">{copy.title}</h2>
          <p className="mt-1 text-platform-sm text-[var(--cv-fg-muted)]">{copy.description}</p>
        </div>
        <Button variant="outline" size="sm" type="button" onClick={() => reset(value => value + 1)}>
          {t("studio.componentCopy.reset")}
        </Button>
      </div>
      <ComposerExample key={`${translator.locale}:${generation}`} copy={copy} />
    </section>
  )
}

function ComposerExample({ copy }: { copy: ReturnType<typeof vitrinaComposerCopy> }) {
  const { translator } = useCodevalancheStudioLocalization()
  const formId = useId()
  const slashMenuId = `${formId}-slash-menu`
  const identity = "vitrina-composer"
  const [draft, setDraft] = useState(copy.sampleDraft)
  const [attachments, setAttachments] = useState<CodevalancheStudioChatPendingAttachment[]>(PREVIEW_INITIAL_ATTACHMENTS)
  const [queue, setQueue] = useState<CodevalancheStudioQueuedPrompt[]>([])
  const [additionalFolderPaths, setAdditionalFolderPaths] = useState<string[]>([])
  const [isRunning, setIsRunning] = useState(true)
  const endRun = useCallback(() => setIsRunning(false), [])
  const previewVoice = useComposerPreviewVoice(endRun)
  const [model, setModel] = useState<NonNullable<ComposerProps["input"]["selectedChatModel"]>>(PREVIEW_DEFAULT_MODEL)
  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  const [showNotice, setShowNotice] = useState(true)
  const [isDraggingFiles, setIsDraggingFiles] = useState(false)
  const [isVoiceRecording, setIsVoiceRecording] = useState(false)
  const [permissions, setPermissions] = useState(PREVIEW_INITIAL_PERMISSIONS)
  const permissionHarness = model.modelChoice?.harnessId === "claude-code" ? "claude-code" : "codex"
  const permission = permissions[permissionHarness]
  const [trigger, setTrigger] = useState<CodevalancheStudioSlashCommandTrigger | null>(null)
  const [slashCommandActiveIndex, setSlashCommandActiveIndex] = useState(0)
  const textarea = useRef<HTMLTextAreaElement | null>(null)
  const chatScrollRef = useRef<HTMLDivElement | null>(null)
  const files = useRef<HTMLInputElement | null>(null)
  const folder = useRef<HTMLInputElement | null>(null)
  const slashMenu = useRef<HTMLDivElement | null>(null)
  const voiceFinish = useRef<(() => Promise<CodevalancheVoiceFinishOutcome>) | null>(null)
  const voiceReply = useRef<ComposerProps["voiceModeReplyRef"]["current"]>(null)
  const dismissedToken = useRef<string | null>(null)
  const counter = useRef(0)
  const previewUrls = useRef(new Set<string>())
  useEffect(() => {
    const urls = previewUrls.current
    return () => { for (const url of urls) URL.revokeObjectURL(url) }
  }, [])
  const attachmentPreview = useCodevalancheChatAttachmentPreviewState()
  const { composerFooterLayout, composerFormRef } = useCodevalancheStudioComposerFooterLayout()
  useCodevalancheStudioComposerEditorLayout({ textareaRef: textarea, value: draft, densityScale: 1, isVoiceRecording, layoutKey: false })

  const commands = normalizeCodevalancheStudioHarnessSlashCommands([
    { name: "review" },
    { name: "compact", provenance: "codevalanche-local" },
  ])
  const options = trigger ? filterCodevalancheStudioSlashCommands(trigger.query, commands) : []
  const activeCommand = options[slashCommandActiveIndex]
  const canSend = !!draft.trim() || attachments.length > 0 || isVoiceRecording

  function dismissSlash() {
    setTrigger(null)
  }

  function focusAt(position: number) {
    requestAnimationFrame(() => {
      textarea.current?.focus()
      textarea.current?.setSelectionRange(position, position)
    })
  }

  function updateSlash(element: HTMLTextAreaElement) {
    const next = detectCodevalancheStudioSlashCommandTrigger(element)
    setTrigger(next)
    if (next?.query !== trigger?.query) setSlashCommandActiveIndex(0)
  }

  function applyCommand(command: CodevalancheStudioHarnessSlashCommand) {
    if (!trigger) return
    const next = replaceCodevalancheStudioSlashCommandToken(draft, trigger, command.insertText)
    setDraft(next.value)
    dismissSlash()
    focusAt(next.cursor)
  }

  function openSlash() {
    const value = textarea.current?.value ?? draft
    const insertAt = textarea.current?.selectionStart ?? value.length
    const prefix = value.slice(0, insertAt)
    const start = insertAt + (prefix && !/\s$/u.test(prefix) ? 1 : 0)
    const next = prefix.padEnd(start, " ") + "/" + value.slice(insertAt)
    const cursor = start + 1
    setDraft(next)
    setTrigger({ start, end: cursor, query: "" })
    setSlashCommandActiveIndex(0)
    focusAt(cursor)
  }

  function stageFiles(selected: File[] | FileList) {
    const staged: CodevalancheStudioChatPendingAttachment[] = Array.from(selected).map(file => {
      const kind = file.type.startsWith("image/") ? "image" : "document"
      const previewUrl = kind === "image" ? URL.createObjectURL(file) : null
      if (previewUrl) previewUrls.current.add(previewUrl)
      return {
        localId: `preview-file-${++counter.current}`,
        fileName: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        kind,
        previewUrl,
        status: "ready",
        error: null,
      }
    })
    setAttachments(previous => [...previous, ...staged])
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (voiceFinish.current && await voiceFinish.current() !== "appended") return
    const body = (textarea.current?.value ?? draft).trim()
    if (!body && attachments.length === 0) return
    counter.current += 1
    const message = { id: `preview-message-${counter.current}`, body, createdAt: new Date().toISOString(), attachments }
    setQueue(previous => [...previous, message])
    setDraft("")
    setAttachments([])
    setAdditionalFolderPaths([])
    setShowNotice(false)
    setIsRunning(true)
    previewVoice.onSubmit()
    dismissSlash()
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.defaultPrevented) return
    if (trigger && (event.key === "ArrowDown" || event.key === "ArrowUp") && options.length > 0) {
      event.preventDefault()
      setSlashCommandActiveIndex(index => moveCodevalancheStudioSlashCommandSelection(index, options.length, event.key === "ArrowDown" ? 1 : -1))
      return
    }
    if (trigger && event.key === "Escape") {
      event.preventDefault()
      dismissSlash()
      return
    }
    if (event.key !== "Enter" || event.shiftKey) return
    event.preventDefault()
    if (activeCommand) applyCommand(activeCommand)
    else event.currentTarget.form?.requestSubmit()
  }

  function discard(id: string) {
    setQueue(previous => previous.filter(message => message.id !== id))
  }

  function editQueued(id: string) {
    const message = queue.find(item => item.id === id)
    if (!message) return
    setDraft(message.body)
    setAttachments([...(message.attachments ?? [])])
    discard(id)
    focusAt(message.body.length)
  }

  // The view still consumes the panel's broader input contract. This fixture supplies its
  // actual composer and queued-bubble inputs; transcript and live transport stay unmounted.
  const composerInput = {
    selectedWorkspace: PREVIEW_WORKSPACE,
    conversation: null,
    workspaces: [],
    conversationId: identity,
    isRunningAgent: isRunning,
    isSubmittingPrompt: false,
    recoveryContinuePending: false,
    desktopAgentProjection: null,
    latestRun: null,
    chatScrollRef,
    chatInputRef: textarea,
    agentPrompt: draft,
    onChangeAgentPrompt: setDraft,
    onStopAgentRun: endRun,
    pendingAttachments: attachments,
    queuedPrompts: queue,
    followUpCapability: PREVIEW_FOLLOW_UP,
    attachmentFeedback: null,
    attachmentCapabilityNotice: showNotice ? "localModelCannotSeeImages" : null,
    onRemoveAttachment: (id: string) => setAttachments(previous => previous.filter(attachment => attachment.localId !== id)),
    onDismissAttachmentFeedback: noop,
    onDismissAttachmentCapabilityNotice: () => setShowNotice(false),
    onAddAttachmentFiles: stageFiles,
    onRemoveQueuedPrompt: discard,
    onEditQueuedPrompt: editQueued,
    onMoveQueuedPrompt: noop,
    onMakeQueuedPromptNext: discard,
    nativePermissionCatalog: PREVIEW_PERMISSIONS[permissionHarness],
    nativePermissionDiscoveryStatus: "ready",
    nativePermissionPolicyReady: true,
    nativePermissionVocabulary: null,
    nativePermissionPreferredProfileId: PREVIEW_INITIAL_PERMISSIONS[permissionHarness].value,
    nativePermission: permission,
    onSelectNativePermission: (value: typeof permission) => setPermissions(previous => ({ ...previous, [permissionHarness]: value })),
    onRetryNativePermissionDiscovery: noop,
    chatModelPickerOpen: modelPickerOpen,
    contextOccupancySnapshot: null,
    readOnlyReason: null,
    selectedChatModel: model,
  } satisfies Partial<ComposerProps["input"]>
  const input = composerInput as unknown as ComposerProps["input"]

  return (
    <div ref={chatScrollRef} className="flex min-w-0 flex-col gap-4 rounded-xl border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] p-4">
      <div className="mx-auto w-full max-w-2xl">
        <CodevalancheStudioQueuedMessageBubblesView input={input}
          chatTranscriptSurfaceId={identity} openAttachmentPreview={attachmentPreview.openAttachmentPreview} />
      </div>
      <CodevalancheStudioChatComposerView
        input={input}
        isolatedPreview={{
          formId, slashMenuId, captureDictation: capturePreviewDictation, voiceSurface: previewVoice.surface,
          modelControls: <CodevalancheVitrinaComposerModelControls model={model} select={setModel} onOpenChange={setModelPickerOpen} isRunning={isRunning} />,
        }}
        attachmentPreviewState={attachmentPreview}
        projectContextOwner={{
          isCreatingContextWorkspace: false, contextWorkspaceError: null, setContextWorkspaceError: noop,
          handleAdoptFolder: async () => {},
          handleCreateContextWorkspace: async mode => {
            if (mode === "existing-folder") setAdditionalFolderPaths(["/vitrina-composer/design-library"])
            return null
          },
          additionalFolderPaths, setAdditionalFolderPaths,
          removeAdditionalFolder: path => setAdditionalFolderPaths(previous => previous.filter(value => value !== path)),
          environmentSelection: null, setEnvironmentSelection: noop, confirmProjectFolder: noop,
          setIsCreatingContextWorkspace: noop, pendingFolderPath: null, setPendingFolderPath: noop,
          composerExecutionContext: { additionalFolderPaths, environment: null },
          projectSwitch: null, setProjectSwitch: noop, selectDraftConversationWorkspace: async () => null,
        }}
        referenceActions={{
          handleProjectPickerOpenChange: noop, selectComposerWorkspace: noop, selectComposerIndividualTask: async () => null,
          setSlashCommandTriggerFromTextarea: updateSlash, dismissComposerTriggerMenu: noop, dismissSlashCommandMenu: dismissSlash,
          focusComposerAt: focusAt, insertComposerTrigger: noop, openSlashCommandMenuFromAddMenu: openSlash,
          applyComposerReferencePick: noop, removeComposerReference: noop, executeSlashCommand: applyCommand,
          handleQuoteSelection: noop, invokeTypedSlashCommand: () => false,
        }}
        submitActions={{
          handleComposerFormSubmit: submit, handleComposerKeyDown: handleKeyDown,
          handlePasteAttachment: event => {
            const selected = Array.from(event.clipboardData.files)
            if (selected.length === 0) return
            event.preventDefault()
            stageFiles(selected)
          },
          handleSelectCheckout: async () => {}, ingestComposerLargeText: () => false,
          openComposerAttachmentPicker: kind => (kind === "folder" ? folder : files).current?.click(),
          syncAgentPromptFromTextarea: element => setDraft(element.value),
          buildFastModeSubmission: () => null, stopOrRedirect: endRun,
        }}
        activeSlashCommandDescendant={activeCommand ? `${slashMenuId}-${activeCommand.id}` : undefined}
        attachmentPreviewZoomPercent={Math.round(100 * attachmentPreview.attachmentPreviewZoom)}
        canQueuePrompt={isRunning && canSend}
        canSubmitPrompt={canSend}
        composerAttachmentAffordance={{ enabled: true, disabledReason: null }}
        composerBannerStack={[]}
        composerFooterLayout={composerFooterLayout}
        composerFormRef={composerFormRef}
        composerReadOnlyReason={null}
        composerReferenceBlockingNotice={null}
        composerReferenceEntries={[]}
        composerReferencesDeliverable={false}
        composerTextareaDisabled={false}
        composerTriggerMenu={null}
        dismissedComposerTriggerTokenRef={dismissedToken}
        fastModeAvailability={{ available: false, bindingKey: null }}
        fastModeBindingKey={null}
        fastModeEnabled={false}
        fastModeValue={null}
        fileInputRef={files}
        filteredProjectWorkspaces={[]}
        folderInputRef={folder}
        followUpNotice={buildCodevalancheStudioComposerFollowUpNotice({ isRunningAgent: isRunning, capability: PREVIEW_FOLLOW_UP })}
        hasComposerBannerStack={false}
        hasComposerTopChrome={false}
        hasGoalCardContent={false}
        hasOperationalComposerBanners={false}
        isDraggingFiles={isDraggingFiles}
        isIndividualTaskContext={false}
        isNewConversationDraft={false}
        isVoiceRecording={isVoiceRecording}
        noModelNotice={null}
        projectPickerOpen={false}
        projectPickerQuery=""
        projectPickerWorkspaces={[]}
        projectSwitchStatus={null}
        queueBanner={undefined}
        retainedContextOccupancy={null}
        runPlanHudView={{
          visible: false, running: false, tone: "running", headline: "", fileSummary: null,
          addedLineCount: 0, deletedLineCount: 0, objective: "", steps: [], stepCountLabel: null,
        }}
        selectedChatModelBaseEffortLevels={[]}
        selectedChatModelEffortLevels={[]}
        selectedChatModelPolicyOption={null}
        selectedModelReason={null}
        selectedPermissionHarnessId={permissionHarness}
        selectedProjectLabel={PREVIEW_WORKSPACE.name}
        setComposerTriggerMenu={noop}
        setFastModeSelection={noop}
        setIsDraggingFiles={setIsDraggingFiles}
        setIsVoiceRecording={setIsVoiceRecording}
        setProjectPickerQuery={noop}
        setSlashCommandActiveIndex={setSlashCommandActiveIndex}
        showProjectPicker={false}
        slashCommandActiveIndex={slashCommandActiveIndex}
        slashCommandMenuOpen={trigger !== null}
        slashCommandMenuRef={slashMenu}
        slashCommandOptions={options}
        slashCommandsDisabledReason={null}
        slashCommandNotice={null}
        slashMenuCommands={commands}
        studioTranslator={translator}
        sendVoiceModeUtterance={async () => "refused"}
        tasksHomeWorkspace={null}
        voiceDictation={{
          engine: { kind: "local" }, engineLabel: null, destination: null, live: null, warm: noop,
          transcribe: async () => { await previewPause(230); return { text: copy.sampleDictation, detectedLanguage: translator.locale, engine: "vitrina" } },
          voiceModePreferences: CODEVALANCHE_VOICE_MODE_DEFAULT_PREFERENCES,
        }}
        voiceFinishRef={voiceFinish}
        voiceModeOwnerId={identity}
        voiceModeReplyRef={voiceReply}
      />
    </div>
  )
}
