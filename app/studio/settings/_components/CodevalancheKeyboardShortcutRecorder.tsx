"use client"

import { useEffect, useRef } from "react"

import { cn } from "@/lib/utils"
import {
  CODEVALANCHE_SHORTCUT_RECORDER_ATTRIBUTE,
  captureCodevalancheKeyboardChord,
  readCodevalancheKeyboardRecorderIntent,
  type CodevalancheKeyboardCaptureEvent,
  type CodevalancheKeyboardCaptureRejection,
} from "@/lib/ui/keyboard-keymap.ts"
import {
  formatCodevalancheKeyboardChord,
  type CodevalancheKeyboardChord,
  type CodevalancheKeyboardPlatform,
} from "@/lib/ui/keyboard-shortcuts.ts"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import type { CodevalancheSettingsLocaleKey } from "@/lib/localization/codevalancheSettingsLocaleKeys"

/** Why a keypress was refused, in the reader's language (#205: it was English). */
const CAPTURE_REJECTION_KEYS: Readonly<Record<CodevalancheKeyboardCaptureRejection, CodevalancheSettingsLocaleKey>> = {
  tab: "settings.shortcuts.capture.tab",
  unreadable: "settings.shortcuts.capture.unreadable",
  "needs-modifier": "settings.shortcuts.capture.needsModifier",
  reserved: "settings.shortcuts.capture.reserved",
}

/**
 * The "Press a key..." field.
 *
 * IT SPELLS NO KEY OF ITS OWN. The whole keypress is handed to
 * `captureCodevalancheKeyboardChord`, which decides what is a chord, what is still
 * the user reaching for a modifier, and what Codevalanche refuses to bind. A
 * comparison written here would be a rule the keymap tests cannot see, and the
 * first rule to drift.
 *
 * IT SWALLOWS EVERY PRESS WHILE FOCUSED. Recording ⌘K must not also open the
 * command palette; that is the difference between recording a shortcut and
 * firing it.
 */
export function CodevalancheKeyboardShortcutRecorder(input: {
  platform: CodevalancheKeyboardPlatform
  chord: CodevalancheKeyboardChord | null
  autoFocus?: boolean
  label: string
  onCapture: (chord: CodevalancheKeyboardChord) => void
  onRejected: (message: string) => void
  onCommit: () => void
  onCancel: () => void
}) {
  const fieldRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (input.autoFocus === false) return
    fieldRef.current?.focus()
  }, [input.autoFocus])

  return (
    <div
      ref={fieldRef}
      role="textbox"
      tabIndex={0}
      aria-label={input.label}
      data-testid="codevalanche-shortcut-recorder"
      {...{ [CODEVALANCHE_SHORTCUT_RECORDER_ATTRIBUTE]: "" }}
      onKeyDown={(event) => {
        // Tab navigates to Condition/Save; it is never a captured binding.
        if (event.key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey) return
        event.preventDefault()
        event.stopPropagation()
        // Bare Escape leaves the field, bare Enter commits. Which keys those
        // are is the keymap module's decision, not this component's.
        const intent = readCodevalancheKeyboardRecorderIntent(event as CodevalancheKeyboardCaptureEvent)
        if (intent === "cancel") {
          input.onCancel()
          return
        }
        if (intent === "commit") {
          input.onCommit()
          return
        }
        const captured = captureCodevalancheKeyboardChord(event as CodevalancheKeyboardCaptureEvent, input.platform)
        if (captured.kind === "pending") return
        if (captured.kind === "rejected") {
          input.onRejected(settingsT(CAPTURE_REJECTION_KEYS[captured.reason]))
          return
        }
        input.onCapture(captured.chord)
      }}
      className={cn(
        "cv-field-surface flex h-[var(--cv-control-md)] min-w-[calc(var(--cv-u)*176)] items-center justify-center rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-3 text-platform-caption font-medium",
        "cursor-text select-none outline-none transition-colors focus-visible:border-[var(--ui-border-strong)]",
        input.chord ? "text-[var(--cv-fg)]" : "text-[var(--cv-fg-muted)]",
      )}
    >
      {input.chord ? <span dir="ltr">{formatCodevalancheKeyboardChord(input.chord, input.platform)}</span> : settingsT("settings.shortcuts.pressAKey")}
    </div>
  )
}
