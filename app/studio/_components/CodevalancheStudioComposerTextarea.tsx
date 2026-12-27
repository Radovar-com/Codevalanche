"use client"

import { memo, useId, useLayoutEffect, type ClipboardEvent, type KeyboardEvent, type RefObject } from "react"
import { invalidateCodevalancheLiveDictationOverlayForValue } from './codevalancheComposerLiveDictationOverlay.ts'
import { isSameTranscriptRowValue } from "./transcript/transcriptTurnRowMemo"
import { useComposerPrediction, type ComposerPredictionContext } from "./useComposerPrediction"
import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { Textarea } from "@/components/ui/textarea"
import { CODEVALANCHE_KEYBOARD_CONTEXT_ATTRIBUTE } from "@/lib/ui/keyboard-keymap.ts"
import { CHAT_INPUT_MIN_ROWS, CODEVALANCHE_STUDIO_SLASH_COMMAND_MENU_ID } from "./codevalancheStudioChatPanelShared"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"

export type CodevalancheStudioComposerTextareaHandlers = {
  onChangeAgentPrompt: CodevalancheStudioChatPanelProps["onChangeAgentPrompt"]
  syncAgentPromptFromTextarea: (textarea: HTMLTextAreaElement) => void
  setSlashCommandTriggerFromTextarea: (textarea: HTMLTextAreaElement) => void
  handlePasteAttachment: (event: ClipboardEvent<HTMLTextAreaElement>) => void
  handleComposerKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void
}

type Props = {
  predictionContext?: ComposerPredictionContext
  inputRef: CodevalancheStudioChatPanelProps["chatInputRef"]
  value: string
  disabled: boolean
  readOnlyReason: string | null
  label: string
  placeholder: string
  slashCommandMenuOpen: boolean
  slashMenuId?: string
  activeSlashCommandDescendant: string | undefined
  handlersRef: RefObject<CodevalancheStudioComposerTextareaHandlers>
}

export const CodevalancheStudioComposerTextarea = memo(function CodevalancheStudioComposerTextarea({
  inputRef, value, disabled, readOnlyReason, label, placeholder, predictionContext,
  slashCommandMenuOpen, slashMenuId = CODEVALANCHE_STUDIO_SLASH_COMMAND_MENU_ID, activeSlashCommandDescendant, handlersRef,
}: Props) {
  useCodevalancheStudioLocalization()
  const prediction = useComposerPrediction(predictionContext, value)
  const predictionId = useId()
  const suggestion = prediction.action ? studioT(`studio.prediction.${prediction.action}`) : null
  const predictionHint = suggestion ? studioT("studio.prediction.hint", { suggestion }) : ""
  useLayoutEffect(() => { invalidateCodevalancheLiveDictationOverlayForValue(inputRef.current) }, [inputRef, value])
  function syncAgentPromptFromTextarea(textarea: HTMLTextAreaElement) {
    handlersRef.current.syncAgentPromptFromTextarea(textarea)
  }
  function setSlashCommandTriggerFromTextarea(textarea: HTMLTextAreaElement) {
    handlersRef.current.setSlashCommandTriggerFromTextarea(textarea)
  }
  function handlePasteAttachment(event: ClipboardEvent<HTMLTextAreaElement>) {
    prediction.dismiss()
    handlersRef.current.handlePasteAttachment(event)
  }
  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (suggestion) {
      prediction.dismiss()
      if (event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey
        && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
        event.preventDefault()
        event.stopPropagation()
        handlersRef.current.onChangeAgentPrompt(suggestion)
        return
      }
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        return
      }
    } else prediction.dismiss()
    handlersRef.current.handleComposerKeyDown(event)
  }
  return (
    <div className="relative min-w-0 flex-1" style={{ textAlign: "start" }}>
    {suggestion ? <div data-composer-prediction="" aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 truncate py-[calc((var(--cv-control-md)-1lh)/2)] text-platform-label text-[var(--ui-text-placeholder)]">{suggestion}</div> : null}
    <span id={predictionId} role="status" aria-live="polite" aria-atomic="true" className="sr-only">{predictionHint}</span>
    <Textarea
      variant="bare"
      dir="auto"
      ref={inputRef}
      // Marks the composer for keymap conditions, so a user can write
      // `!composerFocus` and have Codevalanche actually check it.
      {...{ [CODEVALANCHE_KEYBOARD_CONTEXT_ATTRIBUTE]: "composer" }}
      rows={CHAT_INPUT_MIN_ROWS}
      spellCheck={false}
      value={value}
      onBeforeInput={() => prediction.dismiss()}
      onCompositionStart={() => prediction.dismiss()}
      onDrop={() => prediction.dismiss()}
      onBlur={() => prediction.dismiss()}
      onInput={(event) => { prediction.dismiss(); syncAgentPromptFromTextarea(event.currentTarget) }}
      onChange={(event) => {
        const current = handlersRef.current
        current.onChangeAgentPrompt(event.target.value)
        setSlashCommandTriggerFromTextarea(event.currentTarget)
      }}
      onKeyUp={(event) => syncAgentPromptFromTextarea(event.currentTarget)}
      onClick={(event) => setSlashCommandTriggerFromTextarea(event.currentTarget)}
      onSelect={(event) => setSlashCommandTriggerFromTextarea(event.currentTarget)}
      onPaste={handlePasteAttachment}
      onKeyDown={handleComposerKeyDown}
      disabled={disabled}
      data-composer-read-only={readOnlyReason === null ? undefined : "true"}
      aria-label={label}
      aria-describedby={suggestion ? predictionId : undefined}
      aria-haspopup="listbox"
      aria-controls={slashCommandMenuOpen ? slashMenuId : undefined}
      aria-activedescendant={activeSlashCommandDescendant}
      // Read-only: the reason is the notice above, at AA contrast. The
      // normal placeholder would contradict it, so the slot is left blank: a space, because an
      // empty field takes the interface's direction only while it shows a placeholder.
      placeholder={suggestion ? " " : placeholder}
      className={[
        // A cut-off half line signals that more text continues below.
        "max-h-[var(--cv-size-composer-textarea-max-h)] w-full flex-1 resize-none rounded-none border-0 !px-0 !py-[calc((var(--cv-control-md)-1lh)/2)] text-platform-label text-[var(--codevalanche-neutral-900)] shadow-none disabled:cursor-not-allowed disabled:text-[var(--ui-text-placeholder)]",
        // One line is exactly a control: the padding is what is left of the 32 px control around the text's own line,
        // at every text size (5 px at the default 14/22). The sizer hook owns the height.
        // Keep the wrapper from adding inline baseline space below the editor.
        "cv-composer-input block min-h-[var(--cv-control-md)]",
      ].join(" ")}
    />
    </div>
  )
}, (previous, next) => Object.keys(previous).length === Object.keys(next).length
  && (Object.keys(previous) as Array<keyof Props>).every((key) => Object.hasOwn(next, key)
    && (key === "predictionContext"
      ? isSameTranscriptRowValue(previous.predictionContext, next.predictionContext, 2)
      : Object.is(previous[key], next[key]))))
