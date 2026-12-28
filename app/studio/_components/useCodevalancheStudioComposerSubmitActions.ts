"use client"
import { canQueueAgentChatFollowUp } from "./containers/agentChatComposerAdmission"

import { useEffect, useRef, type ClipboardEvent, type Dispatch, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type RefObject, type SetStateAction } from "react"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { hasComposerSecret } from "./composerSecretText.ts"
import { buildStudioLargePasteFileIdentity } from "./smartLargePaste"
import { buildStudioComposerPasteHandle, decideStudioComposerPaste } from "./codevalancheStudioComposerPasteModel"
import { canAgentChatStopAndRedirect } from "./containers/agentChatSteerFiles"
import { resolveCodevalancheDesktopComposerShortcut, shouldStopCodevalancheComposerOnEscape } from "./codevalancheDesktopComposerShortcuts"
import { isCodevalancheKeyboardCompositionActive, readCodevalancheKeyboardSurfaceContext } from "@/lib/ui/keyboard-surface-context.ts"
import { buildCodevalancheComposerFastModeParameter } from "@/lib/ai/codevalancheComposerFastModeCapability"
import { resolveCodevalancheComposerAlternateFollowUpBehavior } from "@/lib/ai/codevalancheComposerFollowUpContract"
import { extractClipboardAttachmentFiles, normalizeClipboardAttachmentFiles } from "./codevalancheStudioChatClipboard"
import { moveCodevalancheStudioSlashCommandSelection, type CodevalancheStudioHarnessSlashCommand, type CodevalancheStudioSlashCommandTrigger } from "./codevalancheStudioSlashCommands"
import { isCodevalancheStudioComposerAttachShortcut, openCodevalancheStudioComposerAttachmentPicker } from "./codevalancheStudioComposerAttachmentPicker"
import { readCodevalancheDesktopAttachmentPickerBridge } from "@/lib/desktop/chat/codevalancheDesktopAttachmentPickerClient"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import {
  CODEVALANCHE_STUDIO_COMPOSER_SEND_ON_OPEN_CONSUMED_EVENT, armCodevalancheStudioComposerSendOnOpen,
  pendingCodevalancheStudioComposerSendOnOpen, decideCodevalancheStudioComposerSendOnOpen,
  isSameCodevalancheStudioFirstRunModelBinding,
} from "./codevalancheStudioComposerFirstRun"
import { useCodevalancheFirstRunAuthorityGeneration } from "./onboarding/useCodevalancheFirstRunComposerBinding.ts"
import type { CodevalancheComposerExecutionContext } from "@/lib/codevalanche/workspace/workspaceExecutionContext"
import type { StudioChatSubmissionContext } from "./codevalancheStudioChatPanelProps"
import { useCodevalancheChatAttachmentPreviewLifecycle, useCodevalancheChatAttachmentPreviewState } from "./useCodevalancheChatAttachmentPreview"
import { resolveCodevalancheStudioComposerAttachmentAffordance } from "./codevalancheStudioChatPanelModel"
import { resolveCodevalancheComposerFastModeForModel } from "./codevalancheComposerFastModeBinding"
import { useCodevalancheStudioComposerFooterLayout } from "./useCodevalancheStudioComposerFooterLayout"
import { useCodevalancheComposerProjectContext } from "./useCodevalancheComposerProjectContext"
import { useCodevalancheKeymap } from "@/lib/ui/codevalancheKeymapRuntime.ts"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import type { StudioComposerReferenceTrigger } from "./codevalancheStudioComposerTriggerModel"

/** One-shot: finish the send that adopting a folder interrupted. */
const COMPOSER_SUBMIT_AFTER_ADOPT_KEY = "codevalanche-studio:submit-after-adopt"

type Preview = ReturnType<typeof useCodevalancheChatAttachmentPreviewState>
type Project = ReturnType<typeof useCodevalancheComposerProjectContext>

/** A draft producer can defer Send until its edit is committed. */
export type StudioComposerSubmitPreparation = {
  readPhase: () => "ready" | "editing" | "waiting"
  defer: (event: Pick<FormEvent<HTMLFormElement>, "preventDefault">, resume: (form: HTMLFormElement) => void) => boolean
}

type Input = {
  input: CodevalancheStudioChatPanelProps
  composerKeymap: ReturnType<typeof useCodevalancheKeymap>
  composerFormRef: ReturnType<typeof useCodevalancheStudioComposerFooterLayout>["composerFormRef"]
  fileInputRef: RefObject<HTMLInputElement | null>
  folderInputRef: RefObject<HTMLInputElement | null>
  composerOwnerRef: RefObject<{ id: string }>
  submitPreparation?: StudioComposerSubmitPreparation
  composerTriggerMenu: StudioComposerReferenceTrigger | null
  dismissComposerTriggerMenu: () => void
  focusComposerAt: (cursor: number) => void
  executeSlashCommand: (command: CodevalancheStudioHarnessSlashCommand) => void
  invokeTypedSlashCommand?: (value: string, onNativeReady?: () => void) => boolean
  /** Codevalanche's own /goal handles the command; false when the harness declares /goal natively. */
  codevalancheGoalActive?: boolean
  selectComposerWorkspace: (workspaceId: string) => void
  slashCommandOptions: CodevalancheStudioHarnessSlashCommand[]
  slashCommandActiveIndex: number
  slashCommandMenuOpen: boolean
  slashCommandMenuRef: RefObject<HTMLDivElement | null>
  setSlashCommandActiveIndex: Dispatch<SetStateAction<number>>
  setSlashCommandTrigger: Dispatch<SetStateAction<CodevalancheStudioSlashCommandTrigger | null>>
  isNewConversationDraft: boolean
  canSubmitPrompt: boolean
  canQueuePrompt: boolean
  canSubmitComposerPrompt: (promptText: string) => boolean
  /** SOL-24n 0013: why Send cannot go now, in words; null when it can (or has nothing to say). */
  explainComposerSubmitBlock?: (promptText: string) => string | null
  /** SOL-24n 0015: holds a Send the composer can take in a moment; true when held. */
  /** Holds this Send until the box can send; `null` lets a held one go. */
  holdComposerSend?: (promptText: string | null) => boolean
  composerReadOnlyReason: string | null
  composerReferenceBlockingNotice: string | null
  composerAttachmentAffordance: ReturnType<typeof resolveCodevalancheStudioComposerAttachmentAffordance>
  hasUploadingAttachments: boolean
  fastModeAvailability: ReturnType<typeof resolveCodevalancheComposerFastModeForModel>
  fastModeBindingKey: string | null
  fastModeValue: string | null
  handleAdoptFolder: Project["handleAdoptFolder"]
  handleCreateContextWorkspace: Project["handleCreateContextWorkspace"]
  selectDraftConversationWorkspace: Project["selectDraftConversationWorkspace"]
  pendingFolderPath: Project["pendingFolderPath"]
  setPendingFolderPath: Project["setPendingFolderPath"]
  composerExecutionContext: CodevalancheComposerExecutionContext
  setEnvironmentSelection: Project["setEnvironmentSelection"]
  submissionContext?: StudioChatSubmissionContext
  previewAttachment: Preview["previewAttachment"]
  closeAttachmentPreview: Preview["closeAttachmentPreview"]
  adjustAttachmentPreviewZoom: Preview["adjustAttachmentPreviewZoom"]
}

export function useCodevalancheStudioComposerSubmitActions(source: Input) {
  const firstRunAuthorityGeneration = useCodevalancheFirstRunAuthorityGeneration()
  const {
    input, composerKeymap, composerFormRef, fileInputRef, folderInputRef,
    composerOwnerRef, submitPreparation, composerTriggerMenu, dismissComposerTriggerMenu,
    focusComposerAt, executeSlashCommand, selectComposerWorkspace: _selectComposerWorkspace, slashCommandOptions,
    slashCommandActiveIndex, slashCommandMenuOpen, slashCommandMenuRef,
    setSlashCommandActiveIndex, setSlashCommandTrigger, isNewConversationDraft,
    canSubmitPrompt,
    canQueuePrompt, canSubmitComposerPrompt, composerReadOnlyReason,
    composerReferenceBlockingNotice, composerAttachmentAffordance, hasUploadingAttachments,
    fastModeAvailability, fastModeBindingKey, fastModeValue, handleAdoptFolder: _handleAdoptFolder,
    handleCreateContextWorkspace, selectDraftConversationWorkspace, pendingFolderPath,
    setPendingFolderPath, previewAttachment, closeAttachmentPreview, adjustAttachmentPreviewZoom,
    composerExecutionContext, setEnvironmentSelection,
  } = source
  const executionContextAfterAdoptRef = useRef<CodevalancheComposerExecutionContext | null>(null)
  function requestWithCheckout(form: HTMLFormElement, checkout: CodevalancheComposerExecutionContext | null) {
    executionContextAfterAdoptRef.current = checkout
    try {
      form.requestSubmit()
    } finally {
      // A refused or invalid submit must not change a later manual send.
      executionContextAfterAdoptRef.current = null
    }
  }
  const latestPromptRef = useRef(input.agentPrompt)
  latestPromptRef.current = input.agentPrompt
  const deferredSubmitScope = JSON.stringify([input.selectedWorkspace?.id, input.conversationId,
    input.selectedChatRunModelChoice ?? input.selectedChatModel?.modelChoice, input.selectedChatModelId])
  const latestRunAgentLoopRef = useRef({ scope: deferredSubmitScope, run: input.onRunAgentLoop })
  latestRunAgentLoopRef.current = { scope: deferredSubmitScope, run: input.onRunAgentLoop }
  const pendingStopRef = useRef({
    isPendingInitialStartNow: input.isPendingInitialStartNow,
    onStopAgentRun: input.onStopAgentRun,
    composerMenuOpen: Boolean(composerTriggerMenu) || slashCommandMenuOpen || input.chatModelPickerOpen,
  })
  pendingStopRef.current = {
    isPendingInitialStartNow: input.isPendingInitialStartNow,
    onStopAgentRun: input.onStopAgentRun,
    composerMenuOpen: Boolean(composerTriggerMenu) || slashCommandMenuOpen || input.chatModelPickerOpen,
  }
  // Stop (or Esc in the box) with words in it: one gesture stops the turn and
  // sends them as the next one, like Esc + message in Claude Code. An empty
  // box -- or a harness that cannot -- keeps Stop as it always was.
  const redirectNextSubmitRef = useRef<string | null>(null)
  function stopOrRedirect() {
    const message = input.chatInputRef.current?.value ?? input.agentPrompt
    const form = composerFormRef.current
    // A Send still held was pressed before this Stop: it never starts after it.
    source.holdComposerSend?.(null)
    heldAlternateRef.current = null
    // What the box cannot send yet (a file still uploading) must not hold the Stop: the turn
    // stops now, and the words and the file stay in the box.
    const sendsNow = !source.explainComposerSubmitBlock?.(message)
    if (form && sendsNow && !hasComposerSecret(message) && input.isRecoveryContinuePendingNow?.() !== true && canAgentChatStopAndRedirect({ message, isRunning: input.isRunningAgent,
      harnessId: input.selectedChatRunModelChoice?.harnessId ?? input.selectedChatModel?.modelChoice?.harnessId,
      steerSupported: input.followUpCapability?.steerSupported === true })) {
      redirectNextSubmitRef.current = new Date().toISOString()
      form.requestSubmit()
      return
    }
    input.onStopAgentRun()
  }
  // Ctrl+Enter (⌘↩) during a run: this one message goes the other way --
  // queued when the setting is Steer, steered when it is Queue (drumul zilei,
  // 28 Nov 2026; four clicks in Settings before). Read once, like the redirect.
  const alternateNextSubmitRef = useRef(false)
  // The same choice for a Send that is held: the words it was pressed with.
  const heldAlternateRef = useRef<string | null>(null)
  function takeRedirect(): Pick<StudioChatSubmissionContext, "redirect" | "stopPressedAt" | "followUpAlternate"> {
    const stopPressedAt = redirectNextSubmitRef.current
    const alternate = alternateNextSubmitRef.current
      || (heldAlternateRef.current !== null && heldAlternateRef.current === (input.chatInputRef.current?.value ?? input.agentPrompt))
    redirectNextSubmitRef.current = null
    alternateNextSubmitRef.current = false
    heldAlternateRef.current = null
    return {
      ...(stopPressedAt ? { redirect: true as const, stopPressedAt } : {}),
      ...(alternate ? { followUpAlternate: true as const } : {}),
    }
  }
  // The isolated composer also uses the hook without the Studio form.
  function handleComposerFormSubmit(event: FormEvent<HTMLFormElement>) {
    const prepared = prepareComposerFormSubmit(event)
    if (prepared) return input.onRunAgentLoop(event, prepared.fastMode, prepared.context)
  }

  function prepareComposerFormSubmit(event: FormEvent<HTMLFormElement>, githubTaskContext?: string) {
    // A click on Send decides for itself; only the held Send, which leaves without one, keeps Ctrl+Enter's choice.
    if ((event.nativeEvent as SubmitEvent | undefined)?.submitter) heldAlternateRef.current = null
    // Read once, for this submit only: a send that stops early never leaves it set for the next.
    const redirect = takeRedirect()
    const phase = submitPreparation?.readPhase()
    if (phase === "waiting") { event.preventDefault(); return }
    if (input.isRecoveryContinuePendingNow?.()) {
      event.preventDefault()
      return
    }
    const capturedFastMode = buildFastModeSubmission()
    const capturedSubmissionContext: StudioChatSubmissionContext = { ...source.submissionContext, githubTaskContext,
      capturedAt: source.submissionContext?.capturedAt ?? new Date().toISOString(),
      executionContext: executionContextAfterAdoptRef.current ?? composerExecutionContext }
    const onNativeCommandReady = () => {
      const latest = latestRunAgentLoopRef.current
      if (latest.scope === deferredSubmitScope) latest.run(event, capturedFastMode, capturedSubmissionContext)
    }
    if (phase !== "editing" && source.invokeTypedSlashCommand?.(input.chatInputRef.current?.value ?? input.agentPrompt, onNativeCommandReady)) {
      // The deferred send captured the adopted context: it is spent.
      executionContextAfterAdoptRef.current = null
      event.preventDefault()
      return
    }
    // SOL-24n 0013: a Send the composer's own rule refuses says why and keeps
    // the words, instead of ending here (or deeper) without a word.
    const submittedText = input.chatInputRef.current?.value ?? input.agentPrompt
    const blocked = phase === "editing" ? null
      : source.explainComposerSubmitBlock?.(submittedText) ?? null
    if (blocked) {
      event.preventDefault()
      // SOL-24n 0015: what passes by itself holds the Send; it leaves on its own.
      if (redirect.followUpAlternate) heldAlternateRef.current = submittedText
      if (!source.holdComposerSend?.(submittedText)) input.onComposerValidationError(blocked)
      return
    }
    // THE FOLDER THE USER CHOSE BUT HAS NOT COMMITTED TO YET.
    //
    // Materialize it here, at the first submit, and finish the send on the
    // other side of the workspace switch. The switch is a navigation, so the
    // send cannot simply continue in this call — a one-shot token in session
    // storage carries the intent across, and is consumed before the resubmit so
    // a reload can never replay it.
    if (pendingFolderPath) {
      event.preventDefault()
      const folderPath = pendingFolderPath
      const nowMs = Date.now()
      void (async () => {
        const workspaceId = await handleCreateContextWorkspace("existing-folder", folderPath)
        if (!workspaceId) return
        setPendingFolderPath(null)
        try {
          armCodevalancheStudioComposerSendOnOpen({
            storage: window.sessionStorage, workspaceId, conversationId: DRAFT_WORKSPACE_CONVERSATION_ID,
            prompt: submittedText, nowMs, kind: "adopt", executionContext: composerExecutionContext,
          })
        } catch {
          return // The draft is independent of session storage.
        }
      })()
      return
    }
    const checkoutForResume = executionContextAfterAdoptRef.current
    if (submitPreparation?.defer(event, (form) => {
      if (redirect.stopPressedAt) redirectNextSubmitRef.current = redirect.stopPressedAt
      if (redirect.followUpAlternate) alternateNextSubmitRef.current = true
      requestWithCheckout(form, checkoutForResume)
    })) return
    if (source.invokeTypedSlashCommand?.(input.chatInputRef.current?.value ?? input.agentPrompt, onNativeCommandReady)) {
      event.preventDefault()
      return
    }
    // Without Codevalanche's goal controller (or when the harness runs /goal
    // itself), /goal is native harness input; " /goal" is text (R3 FB1).
    // The box, not the last render: a chat link added beside the draft joins it at Send.
    const goal = source.codevalancheGoalActive === false ? null : /^\/goal(?:\s|$)/u.exec(submittedText)
    if (goal && input.onSetConversationGoal) {
      event.preventDefault()
      const objective = submittedText.slice(goal[0].length).trim()
      if (!objective) { input.chatInputRef.current?.focus(); return }
      void input.onSetConversationGoal?.(objective).then((result) => {
        // A goal line placed over the command is the box's new content: keep it.
        if (result.ok && !result.placedInComposer && latestPromptRef.current === submittedText) {
          input.onChangeAgentPrompt("")
          setSlashCommandTrigger(null)
        }
      }).catch(() => { /* Existing goal controller owns its refusal; preserve the prompt. */ })
      return
    }
    // F1: no "Do you trust this folder?" before a send (owner, 3 Nov 2026). A folder
    // without an answer runs without its own Claude settings; the project's settings
    // checkbox is where the person turns them on.
    // Other slash messages remain native harness input; the suggestion menu
    // never constrains commands that the selected harness can execute.
    // The context chosen with an adopted folder belongs to the send that crossed
    // the switch, once. The reset used to sit after this return and never ran,
    // so every later send in the project reused it instead of the picker.
    const executionContext = executionContextAfterAdoptRef.current ?? composerExecutionContext
    executionContextAfterAdoptRef.current = null
    const context: StudioChatSubmissionContext = {
      ...source.submissionContext, ...redirect,
      githubTaskContext,
      capturedAt: source.submissionContext?.capturedAt ?? new Date().toISOString(),
      executionContext,
    }
    if (!githubTaskContext && !executionContext?.environment && input.claudeResume?.intercept(submittedText)) {
      event.preventDefault()
      return
    }
    return { fastMode: buildFastModeSubmission(), context }
  }

  function buildFastModeSubmission() {
    const fastModeParameter = buildCodevalancheComposerFastModeParameter({
      availability: fastModeAvailability,
      value: fastModeValue,
    })
    return fastModeParameter && fastModeBindingKey
      ? { bindingKey: fastModeBindingKey, parameter: fastModeParameter }
      : null
  }

  function syncAgentPromptFromTextarea(textarea: HTMLTextAreaElement) {
    if (textarea.value !== input.agentPrompt) {
      input.onChangeAgentPrompt(textarea.value)
    }
  }
  useEffect(() => {
    if (!slashCommandMenuOpen) return
    setSlashCommandActiveIndex((current) =>
      Math.min(current, Math.max(0, slashCommandOptions.length - 1)),
    )
  }, [slashCommandMenuOpen, slashCommandOptions.length])

  useEffect(() => {
    if (!slashCommandMenuOpen) return

    function handlePointerDown(event: PointerEvent) {
      const target = event.target instanceof Node ? event.target : null
      const textarea = input.chatInputRef.current
      const menu = slashCommandMenuRef.current
      if (!target) return
      if (textarea?.contains(target) || menu?.contains(target)) return
      setSlashCommandTrigger(null)
    }

    document.addEventListener("pointerdown", handlePointerDown)
    return () => document.removeEventListener("pointerdown", handlePointerDown)
  }, [input.chatInputRef, slashCommandMenuOpen])

  function handlePasteAttachment(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = extractClipboardAttachmentFiles(event.clipboardData)
    if (files.length > 0) {
      // While a run is going too (owner, 7 Oct 2026): the file joins the
      // message sent next. Consuming the paste and then returning, as this
      // did during a run, put the clipboard nowhere.
      event.preventDefault()
      void normalizeClipboardAttachmentFiles(files)
        .then((normalizedFiles) => {
          input.onAddAttachmentFiles(normalizedFiles)
        })
        .catch(() => {
          input.onAddAttachmentFiles(files)
        })
      return
    }

    ingestComposerLargeText(event.clipboardData.getData("text/plain"), () => event.preventDefault())
  }

  /**
   * The large-text decision, shared by PASTE and DROP.
   *
   * Drop and paste were already unified at attachment ingest but not here, so a
   * dropped 5000-line log stayed a wall of inline text while the identical
   * pasted one became a collapsed card. One model, one card, both doors.
   *
   * Returns true when the text was consumed (the caller must not let the
   * browser insert it as well).
   */
  function ingestComposerLargeText(text: string, consumeEvent: () => void) {
    // A collapsed paste uploads immediately. Keep sensitive text in the editor
    // so the owner can remove it before either a file or a message is sent.
    if (hasComposerSecret(text)) return false
    const pasteIdentity = buildStudioLargePasteFileIdentity(text)
    // WHERE THE FULL TEXT LIVES: the decision hands the card and the full text
    // back separately, and only the full text goes into the File the attachment
    // store now owns. The card carries a handle, never the bytes, so a large
    // paste is not held twice in memory.
    const pasteDecision = decideStudioComposerPaste({
      text,
      handle: buildStudioComposerPasteHandle(),
      fileName: pasteIdentity.fileName,
    })
    if (pasteDecision.kind !== "collapsed-card") {
      return false
    }

    // A run in flight takes the same card as an idle composer: the card is a
    // file of the message sent next, queued with it (owner, 7 Oct 2026) --
    // EXCEPT when the message will be steered. The live channel takes text
    // only, so a card would turn the person's Steer into a Queue and the agent
    // would not see the paste until its turn ended. With Steer the long text
    // stays inline, as it always did, and reaches the agent now.
    if (input.isRunningAgent && input.followUpCapability?.effectiveBehavior === "steer") {
      return false
    }
    consumeEvent()
    const pastedText = pasteDecision.fullText
    const pasteOwner = composerOwnerRef.current
    input.onAddAttachmentFiles(
      [new File([pastedText], pasteDecision.card.fileName, { type: pasteIdentity.mimeType })],
      {
        largePaste: {
          charCount: pasteDecision.card.charCount,
          lineCount: pasteDecision.card.lineCount,
          byteCount: pasteDecision.card.byteCount,
        },
        // The paste was intercepted, so on any failure the clipboard content
        // must return to the composer instead of being lost with the chip.
        removeFailedUpload: true,
        onRejected: (_file, _message, recoverText = input.onRecoverRejectedComposerText) => {
          const restored = recoverText(pastedText)
          if (composerOwnerRef.current === pasteOwner) focusComposerAt(restored.length)
        },
      },
    )
    return true
  }

  function handlePromptKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    syncAgentPromptFromTextarea(event.currentTarget)
    // Includes the Enter that picks an IME candidate in WebKit (keyCode 229).
    if (isCodevalancheKeyboardCompositionActive(event)) {
      return
    }

    if (composerTriggerMenu && event.key === "Escape") {
      event.preventDefault()
      dismissComposerTriggerMenu()
      return
    }

    if (slashCommandMenuOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault()
        setSlashCommandActiveIndex((current) =>
          moveCodevalancheStudioSlashCommandSelection(current, slashCommandOptions.length, 1),
        )
        return
      }
      if (event.key === "ArrowUp") {
        event.preventDefault()
        setSlashCommandActiveIndex((current) =>
          moveCodevalancheStudioSlashCommandSelection(current, slashCommandOptions.length, -1),
        )
        return
      }
      if (event.key === "Escape") {
        event.preventDefault()
        setSlashCommandTrigger(null)
        return
      }
      if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
        event.preventDefault()
        const command = slashCommandOptions[slashCommandActiveIndex]
        if (command) {
          executeSlashCommand(command)
        } else {
          setSlashCommandTrigger(null)
          composerFormRef.current?.requestSubmit()
        }
        return
      }
    }

    // shortcut: composer-stop-run
    // Audit UI-02 (26 Sep 2026): Escape stops the run, as in Codex and Claude
    // Code. It also reaches a recovery Continue before the replacement run id
    // arrives; the container sends the interrupted run's durable Stop choice.
    // With text in the draft the one button beside the box is Send, so
    // this is the Stop that stays in reach while a correction is being typed.
    // An open menu in the box closed above and never gets this far.
    if (shouldStopCodevalancheComposerOnEscape({
      key: event.key,
      isRunningAgent: input.isRunningAgent,
      recoveryContinuePending: input.isRecoveryContinuePendingNow?.() === true,
      pendingInitialStart: input.isPendingInitialStartNow?.() === true,
    })) {
      event.preventDefault()
      stopOrRedirect()
      return
    }

    if (event.key !== "Enter" || event.shiftKey || event.altKey) {
      return
    }
    if (input.isRecoveryContinuePendingNow?.()) {
      event.preventDefault()
      return
    }

    const livePrompt = event.currentTarget.value
    const canSubmitLivePrompt = canSubmitComposerPrompt(livePrompt)
    const canQueueLivePrompt = canQueueAgentChatFollowUp({ hasWorkspace: Boolean(input.selectedWorkspace),
      isRunning: input.isRunningAgent, promptText: livePrompt, readOnlyReason: composerReadOnlyReason,
      hasUploadingAttachments, blockingNotice: composerReferenceBlockingNotice })
    if (input.isRunningAgent) {
      event.preventDefault()
      // ONE DOOR. Enter during a run goes through the same form submit as the
      // send button: the container tries a real steer into the running agent
      // first and only falls back to the queue when the harness cannot take
      // live input. A separate keyboard-only queue path meant Enter and the
      // button did different things with the same text (B1, 2026-09-09).
      // shortcut: composer-send-alternate
      const alternate = (event.ctrlKey || event.metaKey) && resolveCodevalancheComposerAlternateFollowUpBehavior(input.followUpCapability) !== null
      if (canQueueLivePrompt || canQueuePrompt) {
        heldAlternateRef.current = null
        if (alternate) alternateNextSubmitRef.current = true
        try { event.currentTarget.form?.requestSubmit() } finally { alternateNextSubmitRef.current = false }
        return
      }
      // What passes by itself (a file still uploading) holds Enter as it holds Send.
      if (livePrompt.trim() && source.holdComposerSend?.(livePrompt)) heldAlternateRef.current = alternate ? livePrompt : null
      return
    }

    event.preventDefault()
    if (canSubmitLivePrompt || canSubmitPrompt) {
      event.currentTarget.form?.requestSubmit()
      return
    }
    // SOL-24n 0013: Enter that cannot send says why, as Send does.
    const blocked = source.explainComposerSubmitBlock?.(livePrompt) ?? null
    if (blocked && !source.holdComposerSend?.(livePrompt)) input.onComposerValidationError(blocked)
  }

  function focusCodevalancheAgentComposer() {
    const textarea = input.chatInputRef.current
    if (!textarea) return
    textarea.focus()
    const cursorPosition = textarea.value.length
    textarea.setSelectionRange(cursorPosition, cursorPosition)
  }

  useEffect(() => {
    function handleComposerShortcut(event: KeyboardEvent) {
      // A click leaves focus on Send, or on the document when Send becomes a
      // spinner. The textarea handler cannot see either Escape. Read the same
      // admission latch at key time, and leave menus and other fields alone.
      const target = event.target
      const fromSendOrDocument = target === document || target === document.body ||
        (target instanceof HTMLButtonElement && target.type === "submit" &&
          Boolean(composerFormRef.current?.contains(target)))
      if (fromSendOrDocument && !event.defaultPrevented && !event.isComposing &&
        !pendingStopRef.current.composerMenuOpen &&
        !document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]') &&
        shouldStopCodevalancheComposerOnEscape({
          key: event.key,
          isRunningAgent: false,
          recoveryContinuePending: false,
          pendingInitialStart: pendingStopRef.current.isPendingInitialStartNow?.() === true,
        })) {
        event.preventDefault()
        pendingStopRef.current.onStopAgentRun()
        return
      }
      // The chord comes from the registry and the user's keymap, never from a
      // comparison here: this is the binding the Shortcuts settings row edits.
      if (event.defaultPrevented) return
      const shortcut = resolveCodevalancheDesktopComposerShortcut(event, composerKeymap, undefined,
        readCodevalancheKeyboardSurfaceContext(document))
      if (shortcut !== "focus_composer") return
      const modal = document.activeElement?.closest('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')
        ?? document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')
      if (modal && !modal.contains(input.chatInputRef.current)) return
      event.preventDefault()
      focusCodevalancheAgentComposer()
    }

    window.addEventListener("keydown", handleComposerShortcut)
    return () => window.removeEventListener("keydown", handleComposerShortcut)
  }, [input.chatInputRef, composerFormRef, composerKeymap])

  /**
   * Moving the draft into a checkout — the project's own directory, or a
   * worktree beside it.
   *
   * Checkout choice is draft execution context; the base project never moves.
   */
  async function handleSelectCheckout(checkoutPath: string) {
    setEnvironmentSelection({ kind: "existing-worktree", path: checkoutPath })
  }

  // Both sources wait for the exact draft and the same gate as a manual Send.
  useEffect(() => {
    const workspaceId = input.selectedWorkspace?.id
    if (!workspaceId) return
    let pending
    try {
      pending = pendingCodevalancheStudioComposerSendOnOpen(window.sessionStorage, COMPOSER_SUBMIT_AFTER_ADOPT_KEY)
    } catch {
      return
    }
    if (!pending) return
    const { token } = pending
    if (token.kind === "adopt" && token.conversationId !== DRAFT_WORKSPACE_CONVERSATION_ID) return
    const modelBinding = input.selectedChatModel?.modelChoice
      ? { modelId: input.selectedChatModel.id, modelChoice: input.selectedChatModel.modelChoice, ...(firstRunAuthorityGeneration ? { catalogGeneration: firstRunAuthorityGeneration } : {}) }
      : null
    const decision = decideCodevalancheStudioComposerSendOnOpen({
      token,
      workspaceId,
      conversationId: input.conversationId ?? null,
      body: input.chatInputRef?.current?.value ?? "",
      canSubmit: canSubmitPrompt,
      nowMs: Date.now(),
      modelBinding,
      bindingLoading: input.chatModelsStatus === "loading" || Boolean(token.modelBinding?.catalogGeneration && !firstRunAuthorityGeneration),
    })
    if (decision === "ignore" || decision === "wait") return
    if (!pending.consume()) return
    if (decision === "send") {
      const form = composerFormRef.current
      if (form) requestWithCheckout(form, token.executionContext ?? null)
    } else if (token.modelBinding && !isSameCodevalancheStudioFirstRunModelBinding(token.modelBinding, modelBinding)) {
      input.onComposerValidationError(studioT("studio.composer.submit.chooseModelAgain"))
    }
    window.dispatchEvent(new Event(CODEVALANCHE_STUDIO_COMPOSER_SEND_ON_OPEN_CONSUMED_EVENT))
  }, [input.selectedWorkspace?.id, input.chatInputRef, input.conversationId, input.agentPrompt, canSubmitPrompt, input.selectedChatModel, input.chatModelsStatus, firstRunAuthorityGeneration])

  useEffect(() => {
    if (!isNewConversationDraft) return

    function handleWorkspaceSwitchPointerDown(event: PointerEvent) {
      const target = event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-codevalanche-workspace-switch-id]")
        : null
      const workspaceId = target?.dataset.codevalancheWorkspaceSwitchId
      if (!workspaceId || workspaceId === input.selectedWorkspace?.id) return
      event.preventDefault()
      event.stopPropagation()
      selectDraftConversationWorkspace(workspaceId)
    }

    document.addEventListener("pointerdown", handleWorkspaceSwitchPointerDown, { capture: true })
    return () => document.removeEventListener("pointerdown", handleWorkspaceSwitchPointerDown, { capture: true })
  }, [
    input.onCreateConversationInWorkspace,
    input.selectedWorkspace?.id,
    input.workspaces,
    isNewConversationDraft,
  ])

  useCodevalancheChatAttachmentPreviewLifecycle(input, previewAttachment, closeAttachmentPreview, adjustAttachmentPreviewZoom)

  /**
   * Q64/Q63: "Add photos & files", "Add folder" and Ctrl+U all land here. In
   * the desktop app the shell's dialog (owned by this window) opens; the
   * hidden inputs are only the web preview's route. See
   * codevalancheStudioComposerAttachmentPicker.ts.
   */
  function openComposerAttachmentPicker(kind: "files" | "folder") {
    void openCodevalancheStudioComposerAttachmentPicker({
      kind,
      bridge: readCodevalancheDesktopAttachmentPickerBridge(),
      openHtmlInput: () => (kind === "files" ? fileInputRef : folderInputRef).current?.click(),
      onFiles: (files) => input.onAddAttachmentFiles(files),
      offerElsewhere: input.onOfferLargeAttachment,
      onNotice: (messages) => input.onAttachmentPickerNotice?.(
        messages.map((message) => studioT(message.key, message.values)).join(" "),
      ),
    })
  }

  function handleComposerKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    // Q63: the chord the "+" menu prints beside "Add photos & files". Refused
    // with the same reason the menu entry shows, so the key and the entry can
    // never disagree about whether attaching is possible.
    if (isCodevalancheStudioComposerAttachShortcut({ ...event, isComposing: event.nativeEvent.isComposing })) {
      event.preventDefault()
      if ((composerReadOnlyReason ?? composerAttachmentAffordance.disabledReason) === null) {
        openComposerAttachmentPicker("files")
      }
      return
    }
    handlePromptKeyDown(event)
  }



  return {
    canSubmitComposerPrompt,
    prepareComposerFormSubmit, handleComposerFormSubmit, handleComposerKeyDown, handlePasteAttachment, handleSelectCheckout, ingestComposerLargeText, openComposerAttachmentPicker, syncAgentPromptFromTextarea, buildFastModeSubmission, stopOrRedirect
  }
}

type SubmitActions = ReturnType<typeof useCodevalancheStudioComposerSubmitActions>
type LocalOnly = "prepareComposerFormSubmit" | "canSubmitComposerPrompt"

/** What the composer needs in order to send. A local transport handles its own submit and has no native draft to prepare. */
export type StudioComposerSubmitActions = Omit<SubmitActions, LocalOnly> & Partial<Pick<SubmitActions, LocalOnly>>
