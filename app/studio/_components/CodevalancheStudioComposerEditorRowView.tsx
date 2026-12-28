"use client"

import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"
import { memo, useContext, useLayoutEffect, useMemo, useRef, type RefObject, type ClipboardEvent, type ComponentProps, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from "react"
import { CornerDownLeft } from "@/components/ui/icons"
import { Spinner } from "@/app/_components/Spinner"
import { Button } from "@/components/ui/button"
import { SimpleTooltip, TOOLTIP_OFFSET_INSIDE_CARD } from "@/components/ui/tooltip"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { resolveCodevalancheStudioNewTaskPlaceholderKey } from "./codevalancheStudioSlashCommands"
import { buildCodevalancheStudioComposerRunningPlaceholder } from "./codevalancheStudioComposerRunningPlaceholder"
import { CodevalancheStudioComposerTextarea, type CodevalancheStudioComposerTextareaHandlers } from "./CodevalancheStudioComposerTextarea"
import type { buildCodevalancheStudioComposerFollowUpNotice } from "./codevalancheStudioComposerFollowUpNoticeModel"
import type { normalizeCodevalancheStudioHarnessSlashCommands } from "./codevalancheStudioSlashCommands"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import type { ComposerPredictionContext } from "./useComposerPrediction"
import { resolveCodevalancheStudioComposerSendStop } from "./codevalancheStudioComposerSubmitGate"
import { AgentChatComposerStopContext } from "./containers/agentChatStopRunActions"
import { WorkshopBeside } from "./studioCreativeDock"
import { useCodevalancheStudioComposerRecipient } from "./useCodevalancheStudioComposerRecipient"

type Props = {
  input: Pick<CodevalancheStudioChatPanelProps, "onChangeAgentPrompt" | "chatInputRef" | "agentPrompt" | "recoveryContinuePending" | "isSubmittingPrompt" | "isRunningAgent" | "isPendingInitialStartNow"> & {
    selectedWorkspace: { id: string; reservedRole?: string | null } | null
    conversationId?: string
    onStopAgentRun?: CodevalancheStudioChatPanelProps["onStopAgentRun"]
    followUpCapability?: CodevalancheStudioChatPanelProps["followUpCapability"]
    pendingAttachments?: CodevalancheStudioChatPanelProps["pendingAttachments"]
    selectedChatRunModelChoice?: CodevalancheStudioChatPanelProps["selectedChatRunModelChoice"]
    selectedChatModel?: CodevalancheStudioChatPanelProps["selectedChatModel"]
  }
  omitUnavailableActions?: boolean
  labelOverride?: string
  placeholderOverride?: string
  voicePreparing?: boolean
  activeSlashCommandDescendant: string | undefined
  canQueuePrompt: boolean
  canSubmitPrompt: boolean
  composerReadOnlyReason: string | null
  composerTextareaDisabled: boolean
  followUpNotice: ReturnType<typeof buildCodevalancheStudioComposerFollowUpNotice>
  handleComposerKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void
  handlePasteAttachment: (event: ClipboardEvent<HTMLTextAreaElement>) => void
  isNewConversationDraft: boolean
  setSlashCommandTriggerFromTextarea: (textarea: HTMLTextAreaElement) => void
  slashCommandMenuOpen: boolean
  slashMenuId?: string
  slashMenuCommands: ReturnType<typeof normalizeCodevalancheStudioHarnessSlashCommands>
  syncAgentPromptFromTextarea: (textarea: HTMLTextAreaElement) => void
  /** Stop, or -- with words in the box -- stop and send them as the next turn. */
  stopOrRedirect?: () => void
  /** Astra 93: the local next-message suggestion; the Studio composer builds it from the full chat props. */
  predictionContext?: ComposerPredictionContext
  /**
   * Voice mode's face of the send slot (owner-approved redesign, 9 Nov 2026):
   * the round start button on an empty composer, the "Stop" pill or the
   * Stop/Send capsule while voice mode runs. Null or absent: the plain Send.
   * Built by the Studio composer, which knows voice mode; the web remote and
   * the projects memory composer have none.
   */
  voiceSendSlot?: ReactNode | null
  voiceBesideDraft?: ReactNode
}

type EditorHandlers = CodevalancheStudioComposerTextareaHandlers & {
  onStopAgentRun: Props["input"]["onStopAgentRun"]
  stopOrRedirect: Props["stopOrRedirect"]
}

function editorPlaceholder(input_: Props, recipient: string | null) {
  const { composerReadOnlyReason, input, isNewConversationDraft, slashMenuCommands } = input_
  return composerReadOnlyReason ? "" : (input_.placeholderOverride ?? (input.selectedWorkspace
    // While the agent works the box is still open (owner mockup, 24 Oct 2026).
    ? input.isRunningAgent && !isNewConversationDraft
      ? [recipient, buildCodevalancheStudioComposerRunningPlaceholder({ capability: input.followUpCapability, t: studioT,
          files: input.pendingAttachments, harnessId: input.selectedChatRunModelChoice?.harnessId ?? input.selectedChatModel?.modelChoice?.harnessId })].filter(Boolean).join(" ")
      : recipient ? recipient
      : isNewConversationDraft
      ? studioT(resolveCodevalancheStudioNewTaskPlaceholderKey({ commands: slashMenuCommands }))
      // A task with no project (Codevalanche's own task storage, a
      // workspace with a reserved role) has no project to change:
      // the neutral line keeps the row independent of the workspace model.
      : (input.selectedWorkspace.reservedRole === "tasks_home" || input.selectedWorkspace.reservedRole === "projectless_task")
        ? studioT("studio.core.askCodevalancheAnything")
        : studioT("studio.core.describeWhatToChangeInThisProject")
    : studioT("studio.core.selectOrCreateAProjectFirst")))
}

export function CodevalancheStudioComposerEditorRow(input_: Props) {
  const {
    input, omitUnavailableActions = false, activeSlashCommandDescendant, canQueuePrompt, canSubmitPrompt,
    composerReadOnlyReason, composerTextareaDisabled, handleComposerKeyDown,
    handlePasteAttachment, setSlashCommandTriggerFromTextarea,
    slashCommandMenuOpen, syncAgentPromptFromTextarea, stopOrRedirect, predictionContext,
    voiceSendSlot = null,
  } = input_
  const recipient = useCodevalancheStudioComposerRecipient(input.selectedWorkspace?.id ?? null, input_.isNewConversationDraft ? null : input.conversationId ?? null)
  const handlers: EditorHandlers = {
    onChangeAgentPrompt: input.onChangeAgentPrompt, syncAgentPromptFromTextarea,
    setSlashCommandTriggerFromTextarea, handlePasteAttachment, handleComposerKeyDown,
    onStopAgentRun: input.onStopAgentRun, stopOrRedirect,
  }
  const workshopOpen = useContext(WorkshopBeside)
  const textareaHandlersRef = useRef(handlers)
  useLayoutEffect(() => { textareaHandlersRef.current = handlers })
  // Every hover in the composer is the library's surface tooltip, opening
  // ABOVE its button like the "+" (owner, 9 Nov 2026); the browser's own
  // title box dropped under the composer.
  const sendStop = resolveCodevalancheStudioComposerSendStop({
    isRunningAgent: input.isRunningAgent,
    isSubmittingPrompt: input.isSubmittingPrompt,
    recoveryContinuePending: input.recoveryContinuePending,
    pendingInitialStart: input.isPendingInitialStartNow?.(),
  })
  // The prediction facts stay stable while partial answers arrive. Compare their inputs, not the new wrapper.
  const { scope = "", running = false, terminalKey = null, facts, blocked = false } = predictionContext ?? {}
  const prediction = useMemo(() => facts && { scope, running, terminalKey, facts, blocked },
    [scope, running, terminalKey, facts, blocked])
  return <EditorLine voicePreparing={input_.voicePreparing} voiceBesideDraft={input_.voiceBesideDraft}
    textareaHandlersRef={textareaHandlersRef} chatInputRef={input.chatInputRef} agentPrompt={input.agentPrompt}
    label={input_.labelOverride ?? recipient ?? studioT("studio.core.describeProjectChanges")} placeholder={composerReadOnlyReason || !workshopOpen ? editorPlaceholder(input_, recipient) : studioT("studio.arcade.composerPlaceholder")}
    stopLabel={studioT("studio.core.stopGenerating")} sendLabel={studioT("studio.core.sendMessage")}
    sendingLabel={studioT("studio.core.sendingMessage")} hasStop={Boolean(input.onStopAgentRun)}
    predictionContext={prediction} sendStop={sendStop} slashMenuId={input_.slashMenuId}
    {...{ omitUnavailableActions, activeSlashCommandDescendant, canQueuePrompt, canSubmitPrompt,
      composerReadOnlyReason, composerTextareaDisabled, slashCommandMenuOpen, voiceSendSlot }}
  />
}

type LineProps = Pick<Props, "omitUnavailableActions" | "activeSlashCommandDescendant" | "canQueuePrompt" |
  "canSubmitPrompt" | "composerReadOnlyReason" | "composerTextareaDisabled" | "slashCommandMenuOpen" |
  "voicePreparing" | "voiceBesideDraft" | "voiceSendSlot" | "predictionContext" | "slashMenuId"> & Pick<Props["input"], "chatInputRef" | "agentPrompt"> & {
  textareaHandlersRef: RefObject<EditorHandlers>
  label: string
  placeholder: string
  stopLabel: string
  sendLabel: string
  sendingLabel: string
  hasStop: boolean
  sendStop: ReturnType<typeof resolveCodevalancheStudioComposerSendStop>
}

const EditorLine = memo(ComposerEditorLine)

function ComposerEditorLine({
  chatInputRef, agentPrompt, textareaHandlersRef, predictionContext, label, placeholder, hasStop,
  composerTextareaDisabled, composerReadOnlyReason, activeSlashCommandDescendant, slashCommandMenuOpen,
  slashMenuId, sendStop, stopLabel, sendLabel, sendingLabel, voiceSendSlot, voiceBesideDraft, voicePreparing,
  omitUnavailableActions, canQueuePrompt, canSubmitPrompt,
}: LineProps) {
  const stopControl = hasStop ? (
    <SimpleTooltip label={stopLabel} side="top" variant="surface" sideOffset={TOOLTIP_OFFSET_INSIDE_CARD}>
    <ComposerStopButton
      handlersRef={textareaHandlersRef}
      running={sendStop === "running"}
      chatInputRef={chatInputRef}
      agentPrompt={agentPrompt}
      data-testid={PLAYLIST_TEST_IDS.stop}
      aria-label={stopLabel}
      className="bg-[var(--codevalanche-neutral-900)] p-0 text-[var(--codevalanche-neutral-50)] transition-colors ui-hover-surface [--cv-surface-hover:var(--codevalanche-neutral-800)] [--cv-hover-surface-ink:var(--codevalanche-neutral-50)]"
    >
      {/* The stop mark is a filled block of the 8 step (the status dot's size), not a 16 icon: a full icon reads as a checkbox. */}
      <span aria-hidden="true" data-glyph="" data-testid="composer-stop-mark" className="block size-[var(--cv-space-2)] rounded-none bg-current" />
    </ComposerStopButton>
    </SimpleTooltip>
  ) : null
  return (
    <div
              data-testid="codevalanche-composer-editor-row"
              // No min-height on this row. It used to carry the density
              // min-height token, which with `items-end` parked the 32px
              // buttons at the bottom of a 40px row — that leftover 8px above
              // them, on top of the card's own 8px, is exactly the "more space
              // above than below" the composer was reporting. The row is now
              // content-sized, so the card's padding is the only inset and it
              // is equal on both sides.
              //
              // ONE row, always (owner, 10 Oct 2026, "like Claude"): the draft
              // and Send side by side, whatever the draft's length. The text
              // wraps inside the editor, before Send, and the editor grows.
              // `items-end`, not `items-center`: centring would float Send in
              // the middle of a tall box, which is not where a composer's
              // actions live. It stays at the bottom, on the last line, next to
              // the caret.
              //
              // Recording no longer changes this row: the strip lives with the
              // microphone in the run bar, so dictating leaves the draft and
              // Send exactly where they were.
              className={voicePreparing
                ? "flex items-end gap-2 [&_textarea:placeholder-shown]:[field-sizing:content] [&_textarea:placeholder-shown]:!h-auto"
                : "flex items-end gap-2"}
            >
            <CodevalancheStudioComposerTextarea
              predictionContext={predictionContext}
              inputRef={chatInputRef}
              value={agentPrompt}
              disabled={composerTextareaDisabled}
              readOnlyReason={composerReadOnlyReason}
              label={label}
              placeholder={placeholder}
              slashCommandMenuOpen={slashCommandMenuOpen}
              slashMenuId={slashMenuId}
              activeSlashCommandDescendant={activeSlashCommandDescendant}
              handlersRef={textareaHandlersRef}
            />
            {/*
              Send sits beside the draft, at the right — the composer opens as
              one line, not as an editor with a toolbar under it. The
              microphone moved to the run bar under the box (owner, 9 Oct
              2026), so Send is the only control here and the draft has the
              rest of the line.

              Send stays on the LAST line (owner, 10 Oct 2026, "like Claude":
              the text wraps before Send, Send stays on the last line). It
              replaced a stacked layout that, once the draft needed a second
              line, gave the text the card's full width and dropped Send onto
              a row of its own. Since the voice redesign (9 Nov 2026) Send and
              the voice controls are 32px (lighter, Maintainer 10 Nov 2026) and one
              editor line is 32px too (5px padding around a 22px line), but a denser or larger chat
              font changes the line, so the slot still follows it. Its slot is
              exactly one editor line tall (`--cv-composer-editor-line-box`,
              published on this row by useCodevalancheStudioComposerEditorLayout
              from the textarea's real line height, padding and density
              minimum) and centres Send in it: with one line the slot IS the
              editor, so Send is centred on that line; with more, it is the
              bottom line. Everything that configures the run, voice included,
              is in the bar below.
            */}
            {/* One button at the end in every state but one (Maintainer, 14 Nov 2026),
                so nothing is reserved and the draft keeps its width as the box
                fills and empties. Only voice mode's face keeps Stop beside it
                while a run goes: two real buttons. Never shorter than Send
                (one scale, 16 Nov 2026): the line box is read back from computed
                styles rounded to five digits (31.99998 px at an 18 px chat font),
                which let the 32 px Send hang 1/64 px below the editor. */}
            <div data-testid="codevalanche-composer-send-slot" className="relative flex h-[var(--cv-composer-editor-line-box,2.125rem)] min-h-[var(--cv-control-md)] min-w-0 shrink-0 items-center justify-end gap-1">
                {sendStop === "running" && !voiceSendSlot ? voiceBesideDraft : null}
                {sendStop === "recovering" || (sendStop === "admitting" && stopControl) ? stopControl : sendStop === "preparing" || sendStop === "admitting" ? (omitUnavailableActions ? null : (
                  <Button
                    variant="unstyled"
                    size="icon-composer"
                    type="button"
                    disabled
                    aria-busy="true"
                    aria-label={sendingLabel}
                    className="bg-[var(--codevalanche-neutral-900)] p-0 text-[var(--codevalanche-neutral-50)] disabled:opacity-70"
                  >
                    <Spinner size="sm" />
                  </Button>
                )) : sendStop === "running" ? (
                  // ONE Send while a run is going (owner mockup, 24 Oct 2026):
                  // the Studio decides by itself whether the message goes into
                  // the live turn or waits for its end -- never a Steer/Queue
                  // choice. RETIRED HERE: a Send labelled "Queue follow-up
                  // message" that replaced Stop.
                  // ONE BUTTON, LIKE CLAUDE (Maintainer, 14 Nov 2026): with voice
                  // mode off the end of the line holds Stop while the box is
                  // empty and Send as soon as there is something to send; Stop
                  // comes back when the box is emptied, and Escape stops at any
                  // time. RETIRED HERE: Stop beside Send (13 Nov). Voice mode's
                  // face keeps Stop beside it.
                  !voiceSendSlot ? canQueuePrompt ? (
                      <SimpleTooltip label={sendLabel} side="top" variant="surface" sideOffset={TOOLTIP_OFFSET_INSIDE_CARD}>
                      <Button
                        variant="unstyled"
                        size="icon-composer"
                        type="submit"
                        data-testid={PLAYLIST_TEST_IDS.send}
                      aria-label={sendLabel}
                        className="bg-[var(--codevalanche-neutral-900)] p-0 text-[var(--codevalanche-neutral-50)] transition-colors ui-hover-surface [--cv-surface-hover:var(--codevalanche-neutral-800)] [--cv-hover-surface-ink:var(--codevalanche-neutral-50)]"
                      >
                        <CornerDownLeft aria-hidden="true" />
                      </Button>
                      </SimpleTooltip>
                    ) : stopControl : <>
                    {stopControl}
                    {voiceSendSlot}
                  </>
                ) : voiceSendSlot ? voiceSendSlot : omitUnavailableActions && !canSubmitPrompt ? null : (
                  <SimpleTooltip label={sendLabel} side="top" variant="surface" sideOffset={TOOLTIP_OFFSET_INSIDE_CARD}>
                    <Button
                      variant="unstyled"
                      size="icon-composer"
                      type="submit"
                      disabled={!canSubmitPrompt}
                      data-testid={PLAYLIST_TEST_IDS.send}
                      aria-label={sendLabel}
                      className="bg-[var(--cv-accent)] p-0 text-[var(--cv-accent-contrast)] transition-colors ui-hover-primary disabled:bg-[var(--cv-color-composer-disabled)] disabled:text-white"
                    >
                      <CornerDownLeft aria-hidden="true" />
                    </Button>
                  </SimpleTooltip>
                )}
              </div>
            </div>
  )
}

/**
 * COR-STOP5 (Maintainer, 6 Dec 2026: "fără pauză"): Stop answers its first press, like Codex and Claude.
 * The 450 ms send-gesture pause of SOL-24n 0029 is gone: it silently swallowed a deliberate Stop
 * pressed right after Ctrl+Enter queued a message (proba Chat final3, t05-stop-2/3). The cost Maintainer
 * accepted: the second click of a double-click on Send now lands on Stop and stops the new turn.
 */
function ComposerStopButton({ handlersRef, running, chatInputRef, agentPrompt, onClick, onPointerDown, onPointerCancel, children, ...props }: ComponentProps<typeof Button> & {
  handlersRef: RefObject<EditorHandlers>
  running: boolean
  chatInputRef: Props["input"]["chatInputRef"]
  agentPrompt: string
  children: ReactNode
}) {
  // Only the mounted Stop button needs the current run's press target on each update.
  const stop = useContext(AgentChatComposerStopContext)
  const pointerStop = useRef<Props["input"]["onStopAgentRun"]>(undefined)
  const rememberPress = (event: PointerEvent<HTMLButtonElement>) => {
    onPointerDown?.(event)
    if (!event.isPrimary || event.button !== 0) return
    pointerStop.current = undefined
    if (event.defaultPrevented) return
    pointerStop.current = stop?.captureVisiblePress?.() ?? stop ?? handlersRef.current.onStopAgentRun
  }
  const cancelPress = (event: PointerEvent<HTMLButtonElement>) => {
    onPointerCancel?.(event)
    if (event.isPrimary) pointerStop.current = undefined
  }
  const readClick = (event: MouseEvent<HTMLButtonElement>) => {
    onClick?.(event)
    const pressed = pointerStop.current
    pointerStop.current = undefined
    if (event.defaultPrevented) return
    // Both activations go through the composer's check for text typed before React updated.
    const activate = event.detail > 0 ? pressed : stop ?? handlersRef.current.onStopAgentRun
    if (!activate) return
    const redirect = running && handlersRef.current.stopOrRedirect
    if (redirect && (chatInputRef.current?.value ?? agentPrompt).trim()) {
      redirect()
      return
    }
    return activate
  }
  const press = stop?.forClick?.(readClick) ?? ((event: MouseEvent<HTMLButtonElement>) => { void readClick(event)?.() })
  return <Button variant="unstyled" size="icon-composer" type="button" {...props}
    onPointerDown={rememberPress} onPointerCancel={cancelPress} onClick={press}>{children}</Button>
}
