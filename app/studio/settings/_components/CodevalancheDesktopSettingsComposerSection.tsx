"use client"
import { CodevalancheSettingsCannotSaveBanner } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsAtoms"

import { CodevalancheComposerPredictionSetting } from "./CodevalancheComposerPredictionSetting"
import { Input } from "@/components/ui/input"
import { useEffect, useRef, useState } from "react"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import {
  CODEVALANCHE_COMPOSER_AUTO_CONTINUE_MAX_WAIT_MINUTES,
  CODEVALANCHE_COMPOSER_AUTO_CONTINUE_MIN_WAIT_MINUTES,
  CODEVALANCHE_COMPOSER_AUTO_CONTINUE_QUICK_WAIT_MINUTES,
  clampCodevalancheComposerAutoContinueWaitMinutes,
  isCodevalancheComposerAutoContinueQuickWait,
} from "@/lib/ai/codevalancheComposerFollowUpContract"
import {
  listCodevalancheHarnessesWithNativeSteering,
  listCodevalancheHarnessesWithSafeQuestionResume,
} from "@/lib/ai/codevalancheHarnessRegistry"
import { normalizeConversationTitleInstructions } from "@/lib/desktop/settings/index.ts"
import type { CodevalancheDesktopComposerSettings } from "@/lib/desktop/codevalancheDesktopSettings"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
} from "@/lib/ui/settings-layout-styles"

export const CODEVALANCHE_COMPOSER_SETTINGS_TEST_ID = "codevalanche-composer-settings"

/**
 * Composer behavior: one follow-up decision, and one opt-in that acts on the
 * user's behalf.
 *
 * WHY THIS IS A REAL CHOICE NOW. A harness declaration is not a delivery
 * operation, and this row used to be a static "Queue — Recommended" label
 * because no adapter was wired. Two are: Claude Code and Codex both own a
 * live follow-up input, proven by `hasCodevalancheHarnessNativeFollowUpInputAdapter`.
 * The owner found the row unusable (2026-09-04) — it stated a policy nobody
 * could change and described a world that no longer exists — so the setting
 * is a control, and Steer is offered only while some shipped harness can
 * actually deliver.
 */
/** The minutes a custom-wait draft asks for, clamped; null when it asks for nothing (empty, not a number). */
function readCustomWaitDraft(draft: string | null): number | null {
  const text = draft?.trim()
  if (!text) return null
  const value = Number(text)
  return Number.isFinite(value) ? clampCodevalancheComposerAutoContinueWaitMinutes(value) : null
}

export function CodevalancheDesktopSettingsComposerSection(input: {
  /** Browser callers supply the paired PC's real harness capabilities. */
  harnessCapabilities?: { nativeSteering: boolean; safeQuestionResume: boolean }
  settings: CodevalancheDesktopComposerSettings
  isSaving: boolean
  canSave: boolean
  disabledReason?: string | null
  onRetry?: () => void
  onChange: (next: CodevalancheDesktopComposerSettings) => void
}) {
  const [titleDraft, setTitleDraft] = useState(input.settings.conversationTitleInstructions ?? "")
  const titleDirty = useRef(false)
  const latestTitleDraft = useRef({ input, titleDraft })
  latestTitleDraft.current = { input, titleDraft }
  useEffect(() => () => {
    const latest = latestTitleDraft.current
    if (!titleDirty.current || !latest.input.canSave) return
    titleDirty.current = false
    latest.input.onChange({ ...latest.input.settings, conversationTitleInstructions: normalizeConversationTitleInstructions(latest.titleDraft) })
  }, [])
  useEffect(() => {
    if (!titleDirty.current) setTitleDraft(input.settings.conversationTitleInstructions ?? "")
  }, [input.settings.conversationTitleInstructions])
  function commitTitleDraft() {
    if (!titleDirty.current || !input.canSave) return
    titleDirty.current = false
    const value = normalizeConversationTitleInstructions(titleDraft)
    setTitleDraft(value)
    if (value !== (input.settings.conversationTitleInstructions ?? "")) input.onChange({ ...input.settings, conversationTitleInstructions: value })
  }
  const disabled = input.isSaving || !input.canSave
  // A control that can never fire is not shown (owner, 17 Oct 2026): without
  // an executable native resume adapter the auto-continue rows are absent.
  const autoContinueSupported = input.harnessCapabilities?.safeQuestionResume ?? listCodevalancheHarnessesWithSafeQuestionResume().length > 0
  // Steer is offered only while a shipped harness owns a live input operation.
  const steerSupportedByAnyHarness = input.harnessCapabilities?.nativeSteering ?? listCodevalancheHarnessesWithNativeSteering().length > 0
  // Custom is "sticky": a user who typed 45 minutes must not see the field
  // snap back to the quick list on the next render. The stored value decides
  // the initial mode. An externally refreshed custom value must also have a
  // matching option, while the user's own Custom choice remains sticky.
  const [isCustomWait, setIsCustomWait] = useState(
    () => !isCodevalancheComposerAutoContinueQuickWait(input.settings.autoContinueWaitMinutes),
  )
  const showingCustomWait = isCustomWait || !isCodevalancheComposerAutoContinueQuickWait(input.settings.autoContinueWaitMinutes)
  // The custom minutes are typed text until the person leaves the field or
  // presses Enter. Saving every keystroke clamped an emptied field to 1 minute
  // (then "30" typed after it read "130") and the field went disabled during
  // each save, dropping keys. Null: not editing, the saved value is shown.
  const [waitDraft, setWaitDraft] = useState<string | null>(null)
  const latestWaitDraft = useRef({ input, waitDraft })
  latestWaitDraft.current = { input, waitDraft }
  useEffect(() => () => {
    const latest = latestWaitDraft.current
    const minutes = readCustomWaitDraft(latest.waitDraft)
    if (minutes === null || !latest.input.canSave || minutes === latest.input.settings.autoContinueWaitMinutes) return
    latest.input.onChange({ ...latest.input.settings, autoContinueWaitMinutes: minutes })
  }, [])
  function commitWaitDraft() {
    const minutes = readCustomWaitDraft(waitDraft)
    setWaitDraft(null)
    if (minutes !== null && input.canSave && minutes !== input.settings.autoContinueWaitMinutes) patch({ autoContinueWaitMinutes: minutes })
  }

  function patch(partial: Partial<CodevalancheDesktopComposerSettings>) {
    input.onChange({ ...input.settings, ...partial })
  }

  const waitDisabled = disabled || !input.settings.autoContinueNonCriticalQuestions

  return (
    <section className={SETTINGS_GROUP_CLASS} data-testid={CODEVALANCHE_COMPOSER_SETTINGS_TEST_ID}>
      <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.common.composer")}</h3>
      {!input.canSave && input.disabledReason ? (
        <CodevalancheSettingsCannotSaveBanner reason={input.disabledReason} onRetry={input.onRetry} />
      ) : null}

      <div className={SETTINGS_CARD_CLASS}>
        <CodevalancheComposerPredictionSetting settings={input.settings} canSave={input.canSave} isSaving={input.isSaving} onChange={input.onChange} />
        {input.canSave ? (
          <div className="flex min-w-0 items-center justify-between gap-4 border-b border-[var(--cv-border-subtle)] px-4 py-2">
            <div className="min-w-0">
              <label htmlFor="conversation-title-instructions" className="text-platform-caption font-semibold">{settingsT("settings.conversations.naming")}</label>
              <p id="conversation-title-instructions-hint" className="text-platform-caption text-[var(--cv-fg-muted)]">{settingsT("settings.conversations.namingHint")}</p>
            </div>
            <Input
              id="conversation-title-instructions"
              aria-describedby="conversation-title-instructions-hint"
              className="w-[240px] shrink-0"
              value={titleDraft}
              placeholder={settingsT("settings.conversations.namingExample")}
              onBlur={commitTitleDraft}
              onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur() }}
              onChange={event => { titleDirty.current = true; setTitleDraft(Array.from(event.target.value).slice(0, 240).join("")) }}
              maxLength={480}
            />
          </div>
        ) : null}
        <div className="min-w-0 border-b border-[var(--cv-border-subtle)] px-4 py-2 last:border-b-0">
          <div className="flex min-w-0 items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-platform-caption font-semibold text-[var(--codevalanche-neutral-900)]">
                {settingsT("settings.surface.defaultFollowUpBehavior")}</div>
              <p className="mt-1 text-platform-caption text-[var(--codevalanche-neutral-600)]">
                {settingsT("settings.surface.whatHappensToAMessageYouSendWhile")}</p>
            </div>
            <Select
              value={input.settings.followUpBehavior}
              disabled={disabled || !steerSupportedByAnyHarness}
              onValueChange={(value) => {
                if (value !== "queue" && value !== "steer") return
                patch({ followUpBehavior: value })
              }}
            >
              <SelectTrigger size="default"
                className="w-[calc(var(--cv-u)*160)] shrink-0"
                aria-label={settingsT("settings.surface.defaultFollowUpBehavior")}
                data-testid="codevalanche-composer-follow-up-behavior"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="steer">{settingsT("settings.surface.followUpBehaviorSteerOption")}</SelectItem>
                <SelectItem value="queue">{settingsT("settings.surface.followUpBehaviorQueueOption")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        {autoContinueSupported ? (
          <>
          <div className="flex min-w-0 items-center justify-between gap-4 border-b border-[var(--cv-border-subtle)] px-4 py-2 last:border-b-0">
            <div className="min-w-0">
              <div className="text-platform-caption font-semibold text-[var(--codevalanche-neutral-900)]">
                {settingsT("settings.common.automaticallyContinueNonCriticalQuestions")}</div>
              <p className="mt-1 text-platform-caption text-[var(--codevalanche-neutral-600)]">
                {settingsT("settings.surface.approvalsPermissionRequestsDestructiveActionsAuthenticationCredentialsPurchases")}</p>
            </div>
            <Switch
              checked={input.settings.autoContinueNonCriticalQuestions}
              disabled={disabled}
              aria-label={settingsT("settings.common.automaticallyContinueNonCriticalQuestions")}
              onCheckedChange={(autoContinueNonCriticalQuestions) =>
                patch({ autoContinueNonCriticalQuestions })}
            />
          </div>

          <div className="min-w-0 border-b border-[var(--cv-border-subtle)] px-4 py-2 last:border-b-0">
            <div className="flex min-w-0 items-center justify-between gap-4">
              <div className="min-w-0">
                <div className="text-platform-caption font-semibold text-[var(--codevalanche-neutral-900)]">
                  {settingsT("settings.common.waitBeforeContinuing")}</div>
              </div>
              {/* The literal "custom", not the translated word for it. The value
                  used to be `settingsT("settings.surface.custom")`, which matches
                  the option's value only because the English string happens to be
                  the same token — in Romanian it resolves to "personalizat" and
                  the control would show nothing selected. */}
              <Select
                value={showingCustomWait ? "custom" : String(input.settings.autoContinueWaitMinutes)}
                disabled={waitDisabled}
                onValueChange={(value) => {
                  if (value === "custom") {
                    setIsCustomWait(true)
                    return
                  }
                  setIsCustomWait(false)
                  patch({
                    autoContinueWaitMinutes: clampCodevalancheComposerAutoContinueWaitMinutes(Number(value)),
                  })
                }}
              >
                <SelectTrigger presentation="caption" size="default"
                  aria-label={settingsT("settings.common.waitBeforeContinuing")}
                  className="w-[calc(var(--cv-u)*190)] shrink-0"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CODEVALANCHE_COMPOSER_AUTO_CONTINUE_QUICK_WAIT_MINUTES.map((minutes) => (
                    <SelectItem key={minutes} value={String(minutes)}>
                      {minutes} {settingsT("settings.surface.minutes")}</SelectItem>
                  ))}
                  <SelectItem value="custom">{settingsT("settings.surface.custom081ae3")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {showingCustomWait ? (
              <div className="mt-2 flex items-center justify-end gap-2">
                <label
                  htmlFor="codevalanche-composer-custom-wait"
                  className="text-platform-caption text-[var(--codevalanche-neutral-600)]"
                >
                  {settingsT("settings.surface.minutes11440")}</label>
                <Input
                  variant="strong"
                  id="codevalanche-composer-custom-wait"
                  type="number"
                  inputMode="numeric"
                  min={CODEVALANCHE_COMPOSER_AUTO_CONTINUE_MIN_WAIT_MINUTES}
                  max={CODEVALANCHE_COMPOSER_AUTO_CONTINUE_MAX_WAIT_MINUTES}
                  step={1}
                  value={waitDraft ?? input.settings.autoContinueWaitMinutes}
                  disabled={waitDisabled}
                  aria-label={settingsT("settings.surface.customWaitInMinutes")}
                  className="h-8 w-[var(--cv-size-settings-short-field)] px-2 text-platform-caption"
                  onChange={(event) => setWaitDraft(event.target.value)}
                  onBlur={commitWaitDraft}
                  onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur() }}
                />
              </div>
            ) : null}
          </div>
          </>
        ) : null}
      </div>
    </section>
  )
}
