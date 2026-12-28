"use client"

import { codevalancheSettingsInlineEscape } from "@/app/studio/settings/_components/codevalancheSettingsInlineEscape"
import { useState, type KeyboardEvent } from "react"

import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import {
  captureCodevalancheQuickAskShortcut,
  createDefaultCodevalancheDesktopQuickAskSettings,
  type CodevalancheDesktopQuickAskSettings,
  type CodevalancheQuickAskShortcutRefusal,
} from "@/lib/desktop/codevalancheDesktopQuickAsk"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_CARD_CLASS } from "@/lib/ui/settings-layout-styles"
import { CodevalancheSettingsRow } from "./CodevalancheSettingsRow"
import { InlineError } from "@/components/ui/screen-states"

const CODEVALANCHE_QUICK_ASK_SETTINGS_TEST_ID = "codevalanche-quick-ask-settings"

const REFUSAL_KEYS = {
  unreadable: "settings.quickAsk.refusal.unreadable",
  "needs-two-modifiers": "settings.quickAsk.refusal.needsTwoModifiers",
  "altgr-collision": "settings.quickAsk.refusal.altgrCollision",
  "needs-modifier": "settings.quickAsk.refusal.needsModifier",
  reserved: "settings.quickAsk.refusal.reserved",
} as const satisfies Record<CodevalancheQuickAskShortcutRefusal, string>

/**
 * W6-TRAY (item 22): the system-wide Quick Ask shortcut.
 *
 * One switch (the shortcut on or off) and one recorder. The recorder accepts
 * only what the desktop shell will register — the rules live in
 * `codevalancheDesktopQuickAsk.ts` and are mirrored in Rust — so a chord that
 * would steal a common shortcut is refused HERE, with the reason, and never
 * saved. The running app picks a saved change up within a couple of seconds.
 */
export function CodevalancheDesktopQuickAskSettingsCard(input: {
  readonly settings: CodevalancheDesktopQuickAskSettings
  readonly disabled: boolean
  /** Another application holds the saved shortcut, so it does nothing right now. */
  readonly heldByOtherApp?: boolean
  readonly onChange: (next: CodevalancheDesktopQuickAskSettings) => void
}) {
  const [recording, setRecording] = useState(false)
  const [refusal, setRefusal] = useState<CodevalancheQuickAskShortcutRefusal | null>(null)
  const defaults = createDefaultCodevalancheDesktopQuickAskSettings()

  function onRecorderKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (!recording) return
    if (event.key === "Escape" && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      event.preventDefault()
      setRefusal(null)
      setRecording(false)
      return
    }
    if (event.key === "Tab" && !event.ctrlKey && !event.altKey) return
    event.preventDefault()
    event.stopPropagation()
    const captured = captureCodevalancheQuickAskShortcut({
      key: event.key,
      code: event.code,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
      metaKey: event.metaKey,
      isComposing: event.nativeEvent.isComposing,
    })
    if (captured.kind === "pending") return
    if (captured.kind === "rejected") {
      setRefusal(captured.reason)
      return
    }
    setRefusal(null)
    setRecording(false)
    if (captured.shortcut !== input.settings.shortcut) {
      input.onChange({ ...input.settings, shortcut: captured.shortcut })
    }
  }

  return (
    <div className={SETTINGS_CARD_CLASS} data-testid={CODEVALANCHE_QUICK_ASK_SETTINGS_TEST_ID}>
      <CodevalancheSettingsRow layout="stacked" align="start" title={settingsT("settings.quickAsk.title")} description={settingsT("settings.quickAsk.description")}>
        <Switch
          checked={input.settings.enabled}
          disabled={input.disabled}
          aria-label={settingsT("settings.quickAsk.enabledLabel")}
          onCheckedChange={(enabled) => input.onChange({ ...input.settings, enabled })}
        />
      </CodevalancheSettingsRow>
      <div className="min-w-0 border-b border-[var(--cv-border-subtle)] px-4 py-2 last:border-b-0">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
          <kbd
            data-testid="codevalanche-quick-ask-shortcut"
            className="rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-2 py-1 font-mono text-platform-caption text-[var(--cv-fg)]"
          >
            {recording ? settingsT("settings.quickAsk.pressKeys") : input.settings.shortcut}
          </kbd>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={input.disabled || !input.settings.enabled}
              aria-pressed={recording}
              onClick={() => {
                setRefusal(null)
                setRecording((value) => !value)
              }}
              {...codevalancheSettingsInlineEscape(recording)}
              onKeyDown={onRecorderKeyDown}
              onBlur={() => { setRefusal(null); setRecording(false) }}
            >
              {settingsT("settings.quickAsk.change")}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={input.disabled || input.settings.shortcut === defaults.shortcut}
              onClick={() => {
                setRefusal(null)
                setRecording(false)
                input.onChange({ ...input.settings, shortcut: defaults.shortcut })
              }}
            >
              {settingsT("settings.quickAsk.useDefault")}
            </Button>
          </div>
        </div>
        {input.heldByOtherApp && input.settings.enabled && !refusal ? (
          <p role="status" className="mt-1 text-platform-caption text-[var(--cv-danger)]">
            {settingsT("settings.quickAsk.heldByOtherApp")}
          </p>
        ) : null}
        {refusal ? (
          <InlineError className="mt-1">
            {settingsT(REFUSAL_KEYS[refusal])}
          </InlineError>
        ) : null}
      </div>
    </div>
  )
}
