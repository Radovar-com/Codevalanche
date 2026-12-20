"use client"
import { EmptyState, InlineError } from "@/components/ui/screen-states"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"

import { useEffect, useState } from "react"
import {
  createCodevalancheSettingsMessage,
  translateCodevalancheSettings as settingsT,
  translateCodevalancheSettingsMessage,
  type CodevalancheSettingsMessage,
} from "@/lib/localization/codevalancheSettingsLocalization";
import { asCodevalancheSettingsTranslationKey } from "@/lib/localization/codevalancheSettingsLocaleKeys";
import { SETTINGS_CARD_CLASS, SETTINGS_GROUP_CLASS, SETTINGS_GROUP_TITLE_CLASS, SETTINGS_ROW_DESCRIPTION_CLASS } from "@/lib/ui/settings-layout-styles"

type CodevalancheDesktopSafeResetCategory =
  | "settings"
  | "connections"
  | "cache"
  | "conversation_state"
  | "project_metadata"
  | "selected_project"

interface CodevalancheDesktopSafeResetTarget {
  readonly path: string
  readonly category: CodevalancheDesktopSafeResetCategory
  readonly kind: "file" | "directory"
  readonly fingerprint: string
  readonly workspaceId?: string
  /**
   * Directory targets: the files the native preview counted in the tree, on
   * the same walk that refuses any link or junction inside it. Absent from a
   * host that predates the count.
   */
  readonly fileCount?: CodevalancheDesktopSafeResetFileCount
}

interface CodevalancheDesktopSafeResetFileCount {
  readonly files: number
  /** The tree holds more than `files` (the host's cap): say "more than". */
  readonly moreThanCap: boolean
}

interface CodevalancheDesktopSafeResetPathReport {
  readonly path: string
  readonly category?: CodevalancheDesktopSafeResetCategory
  readonly reason: string
}

interface CodevalancheDesktopSafeResetPlan {
  readonly schemaVersion: 1
  readonly planId: string
  readonly targets: readonly CodevalancheDesktopSafeResetTarget[]
  readonly preserved: readonly CodevalancheDesktopSafeResetPathReport[]
  readonly refused: readonly CodevalancheDesktopSafeResetPathReport[]
}

interface CodevalancheDesktopSafeResetReport {
  readonly schemaVersion: 1
  readonly planId: string
  readonly completed: boolean
  readonly removed: readonly CodevalancheDesktopSafeResetPathReport[]
  readonly preserved: readonly CodevalancheDesktopSafeResetPathReport[]
  readonly refused: readonly CodevalancheDesktopSafeResetPathReport[]
}

interface CodevalancheDesktopSafeResetBridge {
  preview(selectedProjectPaths: readonly string[]): Promise<
    | { readonly ok: true; readonly plan: CodevalancheDesktopSafeResetPlan }
    | { readonly ok: false; readonly error?: string; readonly code?: string }
  >
  apply(selectedProjectPaths: readonly string[], confirmedPlanId: string): Promise<
    | { readonly ok: true; readonly report: CodevalancheDesktopSafeResetReport }
    | { readonly ok: false; readonly error?: string; readonly code?: string }
  >
}

const PLAN_ID_PATTERN = /^[0-9a-f]{64}$/

export function resolveCodevalancheDesktopSafeResetSelectedProjectPaths(
  currentProjectPath: string | null,
  removeCurrentProject: boolean,
): readonly string[] {
  void currentProjectPath
  void removeCurrentProject
  return []
}

export function resolveCodevalancheDesktopSafeResetCanApply(
  planId: string | null,
  confirmedPlanId: string | null,
  busy: boolean,
): boolean {
  return !busy
    && typeof planId === "string"
    && PLAN_ID_PATTERN.test(planId)
    && confirmedPlanId === planId
}

export function CodevalancheDesktopSafeResetSection(input: {
  readonly currentProjectName?: string | null
  readonly currentProjectPath?: string | null
}) {
  const currentProjectPath = input.currentProjectPath?.trim() || null
  const [plan, setPlan] = useState<CodevalancheDesktopSafeResetPlan | null>(null)
  const [previewedProjectPaths, setPreviewedProjectPaths] = useState<readonly string[]>([])
  const [confirmedPlanId, setConfirmedPlanId] = useState<string | null>(null)
  const [report, setReport] = useState<CodevalancheDesktopSafeResetReport | null>(null)
  const [operation, setOperation] = useState<"idle" | "preview" | "apply">("idle")
  const [error, setError] = useState<CodevalancheSettingsMessage | null>(null)
  const safeReset = readCodevalancheDesktopSafeResetBridge()
  const busy = operation !== "idle"

  useEffect(() => {
    setPlan(null)
    setPreviewedProjectPaths([])
    setConfirmedPlanId(null)
    setReport(null)
    setError(null)
  }, [currentProjectPath])

  const preview = async () => {
    const selectedProjectPaths: readonly string[] = []
    setOperation("preview")
    setPlan(null)
    setPreviewedProjectPaths(selectedProjectPaths)
    setConfirmedPlanId(null)
    setReport(null)
    setError(null)
    try {
      const outcome = await safeReset?.preview(selectedProjectPaths)
      if (!outcome || outcome.ok !== true || !isCodevalancheDesktopSafeResetPlan(outcome.plan)) {
        setError(createCodevalancheDesktopSafeResetErrorMessage(outcome))
        return
      }
      if (outcome.plan.targets.some((target) => target.category === "selected_project")) {
        setError(createCodevalancheSettingsMessage("settings.restore.codevalancheCouldNotRequestAResetPreviewFrom"))
        return
      }
      setPlan(outcome.plan)
    } catch {
      setError(createCodevalancheSettingsMessage("settings.restore.codevalancheCouldNotRequestAResetPreviewFrom"))
    } finally {
      setOperation("idle")
    }
  }

  const apply = async () => {
    if (!plan || !resolveCodevalancheDesktopSafeResetCanApply(plan.planId, confirmedPlanId, busy)) return
    setOperation("apply")
    setError(null)
    try {
      const outcome = await safeReset?.apply(previewedProjectPaths, plan.planId)
      if (!outcome || outcome.ok !== true || !isCodevalancheDesktopSafeResetReport(outcome.report)) {
        setError(createCodevalancheDesktopSafeResetErrorMessage(outcome))
        setConfirmedPlanId(null)
        return
      }
      setReport(outcome.report)
    } catch {
      setError(createCodevalancheSettingsMessage("settings.restore.codevalancheCouldNotApplyTheReviewedResetPlan"))
      setConfirmedPlanId(null)
    } finally {
      setOperation("idle")
    }
  }

  return (
    <section
      aria-labelledby="codevalanche-safe-reset-title"
      className={SETTINGS_GROUP_CLASS}
      data-testid="codevalanche-desktop-safe-reset"
    >
      {/* Same anatomy as every Settings group (owner, 12 Oct 2026): the title above the card, one line inside it. */}
      <h3 id="codevalanche-safe-reset-title" className={SETTINGS_GROUP_TITLE_CLASS}>
        {settingsT("settings.restore.resetCodevalancheData")}</h3>
      <div className={SETTINGS_CARD_CLASS}><div className="space-y-4 p-4">
      <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>
        {settingsT("settings.restore.clearCodevalancheSettingsConnectionsCacheConversationsAndRegistered")}</p>

      {!safeReset ? (
        <p role="status" className="text-platform-caption text-[var(--cv-fg-muted)]">
          {settingsT("settings.restore.safeResetIsAvailableInTheCodevalancheDesktop")}</p>
      ) : null}

      <Button variant="native" size="unstyled"
        type="button"
        data-action="preview-safe-reset"
        disabled={!safeReset || busy}
        onClick={() => void preview()}
        className="ui-hover-surface rounded-[var(--cv-radius-control)] border border-[var(--cv-border-strong)] bg-[var(--cv-surface-raised)] px-3 py-2 text-platform-caption font-semibold text-[var(--cv-fg-secondary)] disabled:cursor-not-allowed disabled:opacity-50"
      >
        {operation === "preview" ? settingsT("settings.restore.preparingExactPreview") : plan ? settingsT("settings.restore.refreshExactPreview") : settingsT("settings.restore.previewReset")}
      </Button>

      {error ? (
        <InlineError>
          {translateCodevalancheSettingsMessage(error)}
        </InlineError>
      ) : null}

      {plan ? (
        <div className="space-y-4">
          <CodevalancheDesktopSafeResetPlanPreview plan={plan} onBack={() => { setPlan(null); setConfirmedPlanId(null) }} />
          <label className="flex items-start gap-3 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-strong)] px-3 py-3">
            <Checkbox
              data-action="confirm-safe-reset-plan"
              checked={confirmedPlanId === plan.planId}
              disabled={busy}
              onChange={(event) => setConfirmedPlanId(event.currentTarget.checked ? plan.planId : null)}
              className="mt-1"
            />
            <span className="text-platform-caption text-[var(--cv-fg-secondary)]">
              {settingsT("settings.restore.iReviewedThisExactPlanAndUnderstandThat")}
</span>
          </label>
          <Button variant="native" size="unstyled"
            type="button"
            data-action="apply-safe-reset"
            disabled={!resolveCodevalancheDesktopSafeResetCanApply(plan.planId, confirmedPlanId, busy)}
            onClick={() => void apply()}
            className="ui-hover-destructive [--cv-hover-destructive-fill:var(--cv-danger-hover)] rounded-[var(--cv-radius-control)] bg-[var(--cv-danger)] px-3 py-2 text-platform-caption font-semibold text-destructive-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            {operation === "apply" ? settingsT("settings.restore.resettingCodevalanche") : settingsT("settings.restore.applyReviewedResetAndQuit")}
          </Button>
        </div>
      ) : null}

      {report ? <CodevalancheDesktopSafeResetReportView report={report} /> : null}
      </div></div>
    </section>
  )
}

export function CodevalancheDesktopSafeResetPlanPreview(input: {
  readonly onBack: () => void
  readonly plan: CodevalancheDesktopSafeResetPlan
}) {
  return (
    <section aria-labelledby="codevalanche-safe-reset-preview-title" className="space-y-3">
      <div>
        <h3 id="codevalanche-safe-reset-preview-title" className="text-platform-caption font-semibold text-[var(--cv-fg)]">
          {settingsT("settings.restore.exactResetPreview")}</h3>
        <p className="mt-1 break-all font-mono text-platform-caption text-[var(--cv-fg-muted)]">
          {settingsT("settings.common.planValue", { plan: input.plan.planId })}
        </p>
      </div>
      <CodevalancheDesktopSafeResetPathList
        onBack={input.onBack}
        title={settingsT("settings.restore.willRemove")}
        empty={settingsT("settings.restore.empty.removable")}
        entries={input.plan.targets.map((target) => {
          const fileCount = readCodevalancheDesktopSafeResetTargetFileCount(target)
          return {
            path: target.path,
            detail: `${formatCodevalancheDesktopSafeResetCategory(target.category)} · ${formatCodevalancheDesktopSafeResetKind(target.kind)}${
              fileCount ? ` · ${formatCodevalancheDesktopSafeResetFileCount(fileCount)}` : ""}`,
          }
        })}
      />
      <CodevalancheDesktopSafeResetPathList
        onBack={input.onBack}
        title={settingsT("settings.restore.willPreserve")}
        empty={settingsT("settings.restore.empty.preserved")}
        entries={input.plan.preserved.map((entry) => ({
          path: entry.path,
          detail: formatCodevalancheDesktopSafeResetReason(entry.reason),
        }))}
      />
      <CodevalancheDesktopSafeResetPathList
        onBack={input.onBack}
        title={settingsT("settings.restore.refusedLeftUntouched")}
        empty={settingsT("settings.restore.empty.refused")}
        entries={input.plan.refused.map((entry) => ({
          path: entry.path,
          detail: formatCodevalancheDesktopSafeResetReason(entry.reason),
        }))}
      />
      <p className="text-platform-caption text-[var(--cv-fg-muted)]">
        {settingsT("settings.restore.downloadedLocalModelFilesArePreservedAndAre")}</p>
    </section>
  )
}

/** A directory target's file count, or null when the host sent none or a malformed one. */
function readCodevalancheDesktopSafeResetTargetFileCount(target: {
  readonly fileCount?: unknown
}): CodevalancheDesktopSafeResetFileCount | null {
  const value = target.fileCount
  if (!isRecord(value)) return null
  const files = value.files
  if (typeof files !== "number" || !Number.isSafeInteger(files) || files < 0) return null
  if (typeof value.moreThanCap !== "boolean") return null
  return { files, moreThanCap: value.moreThanCap }
}

/** "12,345 files", "1 file", "no files", "more than 100,000 files", in the interface language. */
function formatCodevalancheDesktopSafeResetFileCount(count: CodevalancheDesktopSafeResetFileCount): string {
  if (count.moreThanCap) return settingsT("settings.restore.fileCountMoreThan", { count: count.files })
  if (count.files === 0) return settingsT("settings.restore.fileCountNone")
  return settingsT("settings.restore.fileCount", { count: count.files })
}



function CodevalancheDesktopSafeResetReportView(input: {
  readonly report: CodevalancheDesktopSafeResetReport
}) {
  return (
    <section aria-live="polite" className="space-y-2 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] px-3 py-3">
      <h3 className="text-platform-caption font-semibold text-[var(--cv-fg)]">
        {input.report.completed ? settingsT("settings.restore.resetCompleted") : settingsT("settings.restore.resetStoppedBeforeCompletion")}
      </h3>
      <p className="text-platform-caption text-[var(--cv-fg-muted)]">
        {settingsT("settings.restore.reportSummary", {
          removed: input.report.removed.length,
          preserved: input.report.preserved.length,
          refused: input.report.refused.length,
        })}
      </p>
    </section>
  )
}

function CodevalancheDesktopSafeResetPathList(input: {
  readonly onBack: () => void
  readonly title: string
  readonly empty: string
  readonly entries: readonly { readonly path: string; readonly detail: string }[]
}) {
  return (
    <section className="space-y-2">
      <h4 className="text-platform-caption font-semibold text-[var(--cv-fg)]">{input.title}</h4>
      {input.entries.length === 0 ? (
        <EmptyState message={input.empty} actionLabel={settingsT("common.back")} onAction={input.onBack} />
      ) : (
        <ul className="space-y-2">
          {input.entries.map((entry) => (
            <li key={`${entry.path}:${entry.detail}`} className="rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] px-3 py-2">
              <code className="block break-all text-platform-caption text-[var(--cv-fg-secondary)]">{entry.path}</code>
              <span className="mt-1 block text-platform-caption text-[var(--cv-fg-muted)]">{entry.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function readCodevalancheDesktopSafeResetBridge(): CodevalancheDesktopSafeResetBridge | null {
  const bridge = (globalThis as typeof globalThis & {
    codevalancheDesktop?: { readonly safeReset?: Partial<CodevalancheDesktopSafeResetBridge> }
  }).codevalancheDesktop?.safeReset
  return typeof bridge?.preview === "function" && typeof bridge.apply === "function"
    ? bridge as CodevalancheDesktopSafeResetBridge
    : null
}

function isCodevalancheDesktopSafeResetPlan(value: unknown): value is CodevalancheDesktopSafeResetPlan {
  if (!isRecord(value)) return false
  return value.schemaVersion === 1
    && typeof value.planId === "string"
    && PLAN_ID_PATTERN.test(value.planId)
    && Array.isArray(value.targets)
    && Array.isArray(value.preserved)
    && Array.isArray(value.refused)
}

function isCodevalancheDesktopSafeResetReport(value: unknown): value is CodevalancheDesktopSafeResetReport {
  if (!isRecord(value)) return false
  return value.schemaVersion === 1
    && typeof value.planId === "string"
    && PLAN_ID_PATTERN.test(value.planId)
    && typeof value.completed === "boolean"
    && Array.isArray(value.removed)
    && Array.isArray(value.preserved)
    && Array.isArray(value.refused)
}

function formatCodevalancheDesktopSafeResetCategory(category: CodevalancheDesktopSafeResetCategory): string {
  const labels: Record<CodevalancheDesktopSafeResetCategory, string> = {
    settings: "settings.restore.category.settings",
    connections: "settings.restore.category.connections",
    cache: "settings.restore.category.cache",
    conversation_state: "settings.restore.category.conversation_state",
    project_metadata: "settings.restore.category.project_metadata",
    selected_project: "settings.restore.category.selected_project",
  }
  return settingsT(asCodevalancheSettingsTranslationKey(labels[category]))
}

function formatCodevalancheDesktopSafeResetKind(kind: string): string {
  if (kind === "file") return settingsT("settings.restore.kind.file")
  if (kind === "directory") return settingsT("settings.restore.kind.directory")
  return settingsT("settings.restore.kind.other")
}

function formatCodevalancheDesktopSafeResetReason(reason: string): string {
  if (reason === "registered_project_not_selected" || reason === "project_not_selected" || reason === "registered_project_root_preserved") {
    return settingsT("settings.restore.reason.registeredProjectNotSelected")
  }
  if (reason === "protected_commsuite_path") {
    return settingsT("settings.restore.reason.protectedCommsuitePath")
  }
  return settingsT("settings.restore.reason.unchanged")
}

export function createCodevalancheDesktopSafeResetErrorMessage(value: unknown): CodevalancheSettingsMessage {
  if (!isRecord(value)) return createCodevalancheSettingsMessage("settings.restore.theNativeSafeResetBridgeIsUnavailable")
  const protection = [value.error, value.code].find(item => typeof item === "string" && item.startsWith("reset_protection_"))
  if (typeof protection === "string") {
    // The refusal says which check stopped it, so it can be acted on.
    return createCodevalancheSettingsMessage("settings.restore.safeResetWasRefusedTechnical", {
      reason: `${settingsT("settings.restore.projectProtectionUnavailable")} (${protection})`,
    })
  }
  const code = typeof value.error === "string"
    ? value.error
    : typeof value.code === "string"
      ? value.code
      : "reset_preview_failed"
  return createCodevalancheSettingsMessage("settings.restore.safeResetWasRefusedTechnical", { reason: code })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
