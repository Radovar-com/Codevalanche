"use client"

import { memo, useId, useLayoutEffect, useRef, type ClipboardEvent, type KeyboardEvent, type RefObject } from "react"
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

type DraftSelection = { text: string; start: number; end: number; direction: HTMLTextAreaElement["selectionDirection"] }

// A chat session owns its input ref even while the pane is closed. Let the
// positions go with that ref, even when another session opens the same draft.
const draftSelections = new WeakMap<Props["inputRef"], Map<string, DraftSelection>>()

export const CodevalancheStudioComposerTextarea = memo(function CodevalancheStudioComposerTextarea({
  inputRef, value, disabled, readOnlyReason, label, placeholder, predictionContext,
  slashCommandMenuOpen, slashMenuId = CODEVALANCHE_STUDIO_SLASH_COMMAND_MENU_ID, activeSlashCommandDescendant, handlersRef,
}: Props) {
  useCodevalancheStudioLocalization()
  const prediction = useComposerPrediction(predictionContext, value)
  // A tab switch can reuse the same textarea. Remember only the most recent
  // drafts in this editor, and never move focus or select inside changed text.
  const previousScope = useRef<string | undefined>(undefined)
  const scope = predictionContext?.scope
  useLayoutEffect(() => {
    const field = inputRef.current
    if (!scope || !field) return
    let positions = draftSelections.get(inputRef)
    if (!positions) {
      positions = new Map<string, DraftSelection>()
      draftSelections.set(inputRef, positions)
    }
    const returning = scope !== previousScope.current
    previousScope.current = scope
    // On navigation the first render can be empty, before the draft arrives.
    // Clearing the open draft, on the other hand, must forget its selection.
    if (returning && !value) return
    const saved = positions.get(scope)
    positions.delete(scope)
    if (!value || disabled || readOnlyReason !== null) return
    if (saved?.text === value && field.value === value) {
      field.setSelectionRange(saved.start, saved.end, saved.direction)
    } else if (returning && field.value === value) {
      // Equal draft strings do not trigger a native value change. Never leave
      // the previous conversation's selection over the new draft.
      field.setSelectionRange(value.length, value.length)
    }
    const remember = () => {
      if (!field || !scope || field.value !== value) return
      if (field.selectionStart === value.length) {
        positions.delete(scope)
        return
      }
      positions.set(scope, { text: value, start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection })
      const oldest = positions.keys().next().value
      if (positions.size > 8 && oldest !== undefined) positions.delete(oldest)
    }
    remember()
    field.addEventListener("selectionchange", remember)
    field.addEventListener("select", remember)
    return () => {
      field.removeEventListener("selectionchange", remember)
      field.removeEventListener("select", remember)
    }
  }, [inputRef, scope, value, disabled, readOnlyReason])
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
