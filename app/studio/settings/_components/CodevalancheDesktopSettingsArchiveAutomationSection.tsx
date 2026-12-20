"use client"

import { codevalancheRouteFetch } from "@/lib/client-runtime/codevalancheRouteRequest"
import { CARD_INSET_CLASS } from "@/lib/ui/surface-styles"
import { DialogSurface } from "@/components/ui/dialog"

import type { ReactNode } from "react"
import { Input } from "@/components/ui/input"
import { useId, useRef, useState } from "react"
import { CodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"

import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { SETTINGS_CARD_CLASS, SETTINGS_GROUP_CLASS } from "@/lib/ui/settings-layout-styles"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import {
  CODEVALANCHE_DESKTOP_ARCHIVE_MAX_DAYS,
  CODEVALANCHE_DESKTOP_ARCHIVE_MIN_DAYS,
  CODEVALANCHE_DESKTOP_ARCHIVE_QUICK_DAYS,
  isCodevalancheDesktopArchiveQuickDays,
  validateCodevalancheDesktopArchiveCustomDays,
  type CodevalancheDesktopArchiveSettings,
} from "@/lib/desktop/settings/codevalancheDesktopArchiveSettings"
import {
  canConfirmCodevalancheArchiveFirstEnable,
  summarizeCodevalancheArchiveSweep,
  type CodevalancheArchiveFirstEnableConfirmation,
  type CodevalancheArchiveSweepSummary,
} from "@/lib/desktop/automations/codevalancheDesktopArchiveAutomation"
import {
  applyCodevalancheArchiveSweep,
  unarchiveCodevalancheAppArchiveEntries,
} from "./codevalancheAppArchiveModel"
import { CodevalancheSettingsRow } from "./CodevalancheSettingsRow"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

export const CODEVALANCHE_ARCHIVE_AUTOMATION_TEST_ID = "codevalanche-archive-automation"

type SweepPlanResponse = {
  readonly ok?: boolean
  readonly confirmation?: CodevalancheArchiveFirstEnableConfirmation
  readonly unevaluatedWorkspaceIds?: readonly string[]
  readonly error?: string
}

/**
 * R2-11: whether a new "Archive after" value can be saved at once, or first
 * needs the same count-and-confirm as turning auto-archive on. Lowering the
 * threshold while auto-archive is on makes the next beat (within a minute)
 * archive everything past the new value, so it is previewed first; raising
 * it, or changing it while auto-archive is off, archives nothing.
 */
export function resolveCodevalancheArchiveDaysChange(
  settings: CodevalancheDesktopArchiveSettings,
  days: number,
): "save" | "preview" {
  return settings.autoArchiveInactiveConversations && days < settings.archiveAfterDays ? "preview" : "save"
}

export async function confirmCodevalancheArchiveSweep<T, U>(input: {
  readonly settings: CodevalancheDesktopArchiveSettings
  /** What the confirmation saves; defaults to turning auto-archive on. */
  readonly next?: CodevalancheDesktopArchiveSettings
  readonly onChange: (next: CodevalancheDesktopArchiveSettings) => boolean | Promise<boolean>
  readonly eligible: readonly T[]
  readonly applySweep: (eligible: readonly T[]) => Promise<readonly U[]>
}): Promise<{ readonly ok: true; readonly outcomes: readonly U[] } | { readonly ok: false; readonly reason: "settings.archive.autoArchive.saveFailed" }> {
  let persisted: boolean
  try {
    persisted = await input.onChange(input.next ?? { ...input.settings, autoArchiveInactiveConversations: true })
  } catch {
    return { ok: false, reason: "settings.archive.autoArchive.saveFailed" }
  }
  if (!persisted) return { ok: false, reason: "settings.archive.autoArchive.saveFailed" }
  return { ok: true, outcomes: await input.applySweep(input.eligible) }
}

/**
 * The auto-archive automation, in Settings > App Archive.
 *
 * THE THRESHOLD IS ALWAYS EDITABLE, INCLUDING WHILE THE TOGGLE IS OFF, because
 * the setting stores it either way. A control greyed out because a switch is off
 * would suggest the number is forgotten when it is not, and the person most
 * likely to want to change it first is the person deciding whether to turn the
 * switch on at all.
 *
 * TURNING IT ON IS A TWO-STEP ACT. The switch does not save on click. It asks
 * the server what the FIRST sweep would archive, shows that exact count, and
 * only then — on an explicit confirmation — saves the preference and archives.
 * The count comes from the same plan that is applied, so the sentence and the
 * action cannot disagree; and each row is applied with the `updatedAt` fence its
 * plan was built from, so a conversation that received a message while the user
 * was reading the dialog is refused rather than archived.
 *
 * TURNING IT OFF IS ONE STEP, and it archives nothing.
 *
 * LOWERING "ARCHIVE AFTER" WHILE IT IS ON IS THE SAME TWO-STEP ACT (R2-11): the
 * lower value would archive within a minute, so the count is shown and the
 * value is saved only on confirmation. A lower value that archives nothing is
 * saved at once.
 */
export function CodevalancheDesktopSettingsArchiveAutomationSection(input: {
  readonly settings: CodevalancheDesktopArchiveSettings
  readonly isSaving: boolean
  readonly canSave: boolean
  readonly disabledReason?: string | null
  readonly onChange: (next: CodevalancheDesktopArchiveSettings) => boolean | Promise<boolean>
  /** Called after a sweep so the archive list can re-read. */
  readonly onArchiveChanged?: () => void
  readonly fetchImpl?: typeof fetch
  /** Rows that belong in the same card, after Archive after (App Archive: Disk cleanup). */
  readonly extraRows?: ReactNode
}) {
  const { translator } = useCodevalancheLocalization()
  const customErrorId = `codevalanche-archive-custom-error-${useId()}`
  const fetchImpl = input.fetchImpl ?? codevalancheRouteFetch
  // Null means "showing the saved value". An empty STRING is a real edit — the
  // user cleared the box — and must be allowed to stay cleared long enough to
  // be refused, rather than snapping back to the saved number mid-keystroke.
  const [customDraft, setCustomDraft] = useState<string | null>(null)
  const [customErrorKey, setCustomError] = useState<string | null>(null)
  const [pending, setPending] = useState<CodevalancheArchiveFirstEnableConfirmation | null>(null)
  /** The settings the pending confirmation saves (auto-archive on, or a lower threshold). */
  const [pendingNext, setPendingNext] = useState<CodevalancheDesktopArchiveSettings | null>(null)
  const settingsKey = `${input.settings.autoArchiveInactiveConversations}:${input.settings.archiveAfterDays}`
  const currentSettingsKey = useRef(settingsKey)
  currentSettingsKey.current = settingsKey
  const [pendingSettingsKey, setPendingSettingsKey] = useState<string | null>(null)
  const [unevaluated, setUnevaluated] = useState<readonly string[]>([])
  const [busy, setBusy] = useState(false)
  const [errorKey, setError] = useState<"archive.list.loadFailed" | "settings.archive.autoArchive.saveFailed" | null>(null)
  const confirmOpener = useRef<HTMLElement | null>(null)
  const [summary, setSummary] = useState<CodevalancheArchiveSweepSummary | null>(null)

  const usingCustom = customDraft !== null || !isCodevalancheDesktopArchiveQuickDays(input.settings.archiveAfterDays)
  const controlsDisabled = input.isSaving || !input.canSave || busy

  async function requestPlan(
    days: number,
    next: CodevalancheDesktopArchiveSettings,
    options: { readonly saveWhenNothingEligible?: boolean } = {},
  ): Promise<void> {
    confirmOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setBusy(true)
    setError(null)
    setSummary(null)
    try {
      const response = await fetchImpl(
        `${codevalancheRoutePath("/api/codevalanche-desktop/archive/sweep-plan")}?preview=1&previewDays=${encodeURIComponent(String(days))}`,
        { cache: "no-store" },
      )
      const body = await response.json().catch(() => null) as SweepPlanResponse | null
      if (currentSettingsKey.current !== settingsKey) return
      if (!response.ok || body?.ok !== true || !body.confirmation) {
        throw new CodevalancheSettingsError(body?.error || "archive_sweep_plan_failed")
      }
      const unevaluatedIds = body.unevaluatedWorkspaceIds ?? []
      if (options.saveWhenNothingEligible && body.confirmation.eligibleCount === 0 && unevaluatedIds.length === 0) {
        void input.onChange(next)
        return
      }
      setUnevaluated(unevaluatedIds)
      setPending(body.confirmation)
      setPendingNext(next)
      setPendingSettingsKey(settingsKey)
    } catch {
      setError("archive.list.loadFailed")
    } finally {
      setBusy(false)
    }
  }

  async function confirmSweep(): Promise<void> {
    if (!pending || pendingSettingsKey !== currentSettingsKey.current) return
    if (!canConfirmCodevalancheArchiveFirstEnable({ plan: pending.plan, unevaluatedWorkspaceIds: unevaluated })) return
    setBusy(true)
    setError(null)
    let completed = false
    try {
      const result = await confirmCodevalancheArchiveSweep({
        settings: input.settings,
        ...(pendingNext ? { next: pendingNext } : {}),
        onChange: input.onChange,
        eligible: pending.plan.eligible,
        applySweep: (eligible) => applyCodevalancheArchiveSweep(eligible, fetchImpl),
      })
      if (!result.ok) {
        setError(result.reason)
        return
      }
      setSummary(summarizeCodevalancheArchiveSweep({ plan: pending.plan, outcomes: result.outcomes }))
      input.onArchiveChanged?.()
      completed = true
    } catch {
      setError("archive.list.loadFailed")
    } finally {
      if (completed) {
        setPending(null)
        setPendingNext(null)
      }
      setBusy(false)
    }
  }

  /**
   * Undo the sweep — and keep what it could not undo.
   *
   * The batch helper has always reported `restored` and `failed` per row, and
   * the ordinary App Archive restore acts on both (CodevalancheAppArchiveSection
   * removes only the restored rows and raises the same error for the rest).
   * This handler awaited the helper, threw the result away, and cleared the
   * summary regardless — so a conversation the server refused stayed archived
   * with nothing left on screen naming it and no way to try it again.
   *
   * Now: restored rows leave the retry list, refused rows stay in it with the
   * Undo control still on them, and the visible count tells the truth about how
   * many are still archived. Everything restored is gone from the list, so a
   * retry can never put a conversation back twice.
   */
  async function undoSweep(): Promise<void> {
    if (!summary || summary.undo.length === 0) return
    setBusy(true)
    setError(null)
    try {
      const result = await unarchiveCodevalancheAppArchiveEntries(summary.undo, fetchImpl)
      const stillArchived = new Set(result.failed.map((ref) => `${ref.workspaceId}:${ref.conversationId}`))
      setSummary((current) => {
        if (!current) return current
        const remaining = current.undo.filter((ref) => stillArchived.has(`${ref.workspaceId}:${ref.conversationId}`))
        if (remaining.length === 0) return null
        return { ...current, undo: remaining, archivedCount: remaining.length, reversible: true }
      })
      if (result.failed.length > 0) setError("archive.list.loadFailed")
      input.onArchiveChanged?.()
    } finally {
      setBusy(false)
    }
  }

  function commitCustomDays(raw: string): void {
    const validation = validateCodevalancheDesktopArchiveCustomDays(raw)
    if (!validation.ok) {
      setCustomError(validation.reasonKey)
      return
    }
    setCustomError(null)
    setCustomDraft(null)
    changeDays(validation.days)
  }

  function changeDays(days: number): void {
    if (days === input.settings.archiveAfterDays) return
    // A plan belongs to the threshold that requested it, not to the next
    // fresh transport revision supplied by the Settings dialog.
    setPending(null)
    setPendingNext(null)
    const next = { ...input.settings, archiveAfterDays: days }
    if (resolveCodevalancheArchiveDaysChange(input.settings, days) === "preview") {
      void requestPlan(days, next, { saveWhenNothingEligible: true })
      return
    }
    void input.onChange(next)
  }

  return (
    <section className={SETTINGS_GROUP_CLASS} data-testid={CODEVALANCHE_ARCHIVE_AUTOMATION_TEST_ID}>
      {!input.canSave && input.disabledReason ? (
        <p role="alert" className="text-platform-caption text-[var(--cv-fg-muted)]">
          {input.disabledReason}
        </p>
      ) : null}

      {/* Each row: its label and one line (owner, 12 Oct 2026). The caveats that used to
          follow, open or behind a "Details" disclosure, are retired rather than hidden. */}
      <div className={SETTINGS_CARD_CLASS}>
        <CodevalancheSettingsRow
          layout="stacked"
          title={translator.t("settings.archive.autoArchive.label")}
          description={translator.t("settings.archive.autoArchive.description")}
        >
          <Switch
            checked={input.settings.autoArchiveInactiveConversations}
            disabled={controlsDisabled}
            aria-label={translator.t("settings.archive.autoArchive.label")}
            onCheckedChange={(next) => {
              if (!next) {
                setPending(null)
                setPendingNext(null)
                void input.onChange({ ...input.settings, autoArchiveInactiveConversations: false })
                return
              }
              void requestPlan(input.settings.archiveAfterDays, { ...input.settings, autoArchiveInactiveConversations: true })
            }}
          />
        </CodevalancheSettingsRow>

        {/* Owner, 17 Oct 2026: the same row as every other quick-list-or-custom
            setting (Composer's wait): a select on the right, the custom number
            under it only while Custom is chosen. */}
        <CodevalancheSettingsRow
          layout="stacked"
          title={translator.t("settings.archive.after.label")}
          after={<>
            {usingCustom ? (
              <label className="mt-2 flex items-center justify-end gap-2">
                <span className="text-platform-caption text-[var(--cv-fg-muted)]">
                  {translator.t("settings.archive.custom.label")}
                </span>
                <Input
                  variant="strong"
                  type="text"
                  inputMode="numeric"
                  aria-label={translator.t("settings.archive.custom.label")}
                  aria-invalid={customErrorKey ? true : undefined}
                  aria-describedby={customErrorKey ? customErrorId : undefined}
                  value={customDraft ?? String(input.settings.archiveAfterDays)}
                  disabled={controlsDisabled}
                  onChange={(event) => {
                    setCustomDraft(event.target.value)
                    setCustomError(null)
                  }}
                  onBlur={(event) => commitCustomDays(event.target.value)}
                  className="h-8 w-[calc(var(--cv-u)*110)] px-2 text-platform-caption"
                />
              </label>
            ) : null}
            {customErrorKey ? (
              <p id={customErrorId} role="alert" className="mt-1 text-right text-platform-caption text-[var(--cv-danger)]">
                {translator.t(customErrorKey, {
                  min: CODEVALANCHE_DESKTOP_ARCHIVE_MIN_DAYS,
                  max: CODEVALANCHE_DESKTOP_ARCHIVE_MAX_DAYS,
                })}
              </p>
            ) : null}
          </>}
        >
          <Select
            value={usingCustom ? "custom" : String(input.settings.archiveAfterDays)}
            disabled={controlsDisabled}
            onValueChange={(value) => {
              if (value === "custom") {
                setCustomDraft(String(input.settings.archiveAfterDays))
                return
              }
              setCustomDraft(null)
              setCustomError(null)
              changeDays(Number(value))
            }}
          >
            <SelectTrigger presentation="caption" size="default"
              aria-label={translator.t("settings.archive.after.label")}
              className="w-[calc(var(--cv-u)*190)] shrink-0"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CODEVALANCHE_DESKTOP_ARCHIVE_QUICK_DAYS.map((days) => (
                <SelectItem key={days} value={String(days)}>
                  {translator.t("settings.archive.after.option.days", { count: days })}
                </SelectItem>
              ))}
              <SelectItem value="custom">{translator.t("settings.archive.after.option.custom")}</SelectItem>
            </SelectContent>
          </Select>
        </CodevalancheSettingsRow>

        {input.extraRows}
      </div>

      {errorKey ? (
        <p role="alert" className="text-platform-caption text-[var(--cv-danger)]">{translator.t(errorKey)}</p>
      ) : null}

      {pending && pendingSettingsKey === settingsKey ? (
        <DialogSurface onCloseAutoFocus={event => { if (confirmOpener.current?.isConnected) { event.preventDefault(); confirmOpener.current.focus() } }} onClose={() => { if (!busy) { setPending(null); setPendingNext(null) } }}><div
          tabIndex={-1}
          aria-label={translator.t("archive.confirm.title")}
          data-testid="codevalanche-archive-first-enable-confirm"
          className="cv-surface-enter rounded-[var(--cv-radius-panel)] focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--cv-focus-ring)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-4 py-3"
        >
          <div className="text-platform-caption font-semibold text-[var(--cv-fg)]">
            {translator.t("archive.confirm.title")}
          </div>
          <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
            {pending.eligibleCount > 0
              ? translator.t("archive.confirm.count", { count: pending.eligibleCount })
              : translator.t("archive.confirm.nothingEligible", { count: pending.thresholdDays })}
          </p>
          {pending.eligibleCount > 0 ? (
            <>
              <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
                {translator.t("archive.confirm.threshold", { count: pending.thresholdDays })}
              </p>
              <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
                {translator.t("archive.confirm.projects", { count: pending.projectCount })}
              </p>
            </>
          ) : null}
          {unevaluated.length > 0 ? (
            <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
              {translator.t("archive.list.partialLoad", { count: unevaluated.length })}
            </p>
          ) : null}
          <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
            {translator.t("archive.confirm.reversible")}
          </p>
          <div className="mt-2 flex gap-2">
            <Button type="button" size="sm" disabled={busy || unevaluated.length > 0} onClick={() => void confirmSweep()}>
              {translator.t("archive.confirm.confirm")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => {
                setPending(null)
                setPendingNext(null)
              }}
            >
              {translator.t("archive.confirm.cancel")}
            </Button>
          </div>
        </div></DialogSurface>
      ) : null}

      {summary ? (
        <div
          role="status"
          data-testid="codevalanche-archive-sweep-summary"
          className={`cv-surface-enter flex flex-wrap items-center justify-between gap-3 px-4 py-3 ${CARD_INSET_CLASS}`}
        >
          <div className="min-w-0">
            <p className="text-platform-caption text-[var(--cv-fg)]">
              {translator.t("archive.sweep.summary", { count: summary.archivedCount })}
            </p>
            {summary.failedCount > 0 ? (
              <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
                {translator.t("archive.sweep.failures", { count: summary.failedCount })}
              </p>
            ) : null}
          </div>
          {summary.reversible ? (
            <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => void undoSweep()}>
              {translator.t("archive.sweep.undo")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
