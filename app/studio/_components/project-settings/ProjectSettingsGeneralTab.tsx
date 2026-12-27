"use client"
import { readProjectRename } from "../../../../lib/generated/contracts/workspace-routes/project-reads.ts"
import { limitTypedWorkspaceName } from "../../../../lib/codevalanche/workspace/workspaceTextLimits.ts"

import { useEffect, useId, useState } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { translateCodevalancheStudio as t, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { SETTINGS_CARD_CLASS, SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"
import { formatCodevalancheStudioProjectRenameFailure } from "../codevalancheStudioFailureMessage.ts"
import { writeCodevalancheStudioProjectIcon } from "../codevalancheStudioProjectIcons.ts"
import { CodevalancheStudioProjectIconMark, useCodevalancheStudioProjectIcon } from "../CodevalancheStudioProjectIcon"
import { CodevalancheStudioProjectIconDialog } from "../CodevalancheStudioProjectIconDialog"
import { useCodevalancheStudioClaudeSettingsTrust } from "../useCodevalancheStudioClaudeSettingsTrust.ts"
import { VisualPicker } from "../CodevalancheStudioVisualPicker"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

export const PROJECT_SETTINGS_ROW = "flex min-w-0 flex-col gap-3 border-t border-[var(--cv-border-subtle)] px-4 py-3 first:border-t-0 sm:flex-row sm:items-center sm:justify-between"
const ERROR = "px-4 pb-3 text-platform-caption text-[var(--cv-danger)]"

type ProjectNameSave =
  | { phase: "idle" | "saving" | "savingPreviousDraft" }
  | { phase: "failed"; attemptedName: string; code?: string; error?: string }

export function ProjectSettingsNameRow(input: {
  name: string
  savedName: string
  saving: boolean
  error: string | null
  onChange(value: string): void
  onSave(): void
}) {
  const nameId = useId()
  const trimmed = input.name.trim()
  return <>
    <div className={PROJECT_SETTINGS_ROW}>
      <label htmlFor={nameId} className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.projectSettings.name")}</label>
      <form className="flex min-w-0 items-center gap-2 sm:w-[calc(var(--cv-u)*320)]" onSubmit={event => { event.preventDefault(); input.onSave() }}>
        <Input id={nameId} data-testid="project-settings-name" dir="auto" value={input.name} aria-invalid={input.error ? true : undefined}
          onChange={event => input.onChange(limitTypedWorkspaceName(event.target))} />
        {trimmed && trimmed !== input.savedName && !input.saving ? <Button type="submit" size="sm" data-testid="project-settings-name-save">{t("studio.core.save")}</Button> : null}
      </form>
    </div>
    {input.error ? <p role="alert" className={ERROR}>{input.error}</p> : null}
  </>
}

/**
 * General (G1–G4): the same with or without a coordinator. Name, the one
 * project icon, cover, conversation background, Claude's folder rules, then
 * Archive (undone from Projects › Archived) and Remove (asks once).
 */
export function ProjectSettingsGeneralTab(input: {
  workspace: { id: string; name: string }
  /** The coordinator's agents are working: archiving or removing asks once and stops them. */
  agentsWorking: boolean
  onArchive(): Promise<boolean>
  /** Already confirmed here; resolves `false` when the project was not removed. */
  onRemove?(): Promise<boolean>
}) {
  const { t } = useCodevalancheStudioLocalization()
  const router = useRouter()
  const [name, setName] = useState(input.workspace.name), [savedName, setSavedName] = useState(input.workspace.name)
  const [nameSave, setNameSave] = useState<ProjectNameSave>({ phase: "idle" })
  const [iconOpen, setIconOpen] = useState(false), [iconFailed, setIconFailed] = useState(false)
  const [visualOpen, setVisualOpen] = useState<"covers" | "projects" | null>(null)
  const [confirm, setConfirm] = useState<"archive" | "remove" | null>(null)
  const [operationPhase, setOperationPhase] = useState<"idle" | "running" | "archiveFailed" | "removeFailed">("idle")
  const busy = operationPhase === "running"
  const failed = operationPhase === "archiveFailed" ? "archive" : operationPhase === "removeFailed" ? "remove" : null
  const icon = useCodevalancheStudioProjectIcon(input.workspace.id)
  const trust = useCodevalancheStudioClaudeSettingsTrust(input.workspace.id, true)
  function editProjectNameState(state: ProjectNameSave): ProjectNameSave {
    if (state.phase === "saving") return { phase: "savingPreviousDraft" }
    return state.phase === "failed" ? { phase: "idle" } : state
  }
  useEffect(() => {
    setName(input.workspace.name)
    setSavedName(input.workspace.name)
    setNameSave(editProjectNameState)
  }, [input.workspace.id, input.workspace.name])
  const trimmed = name.trim()
  const saving = nameSave.phase === "saving" || nameSave.phase === "savingPreviousDraft"
  const nameError = nameSave.phase === "failed" ? formatCodevalancheStudioProjectRenameFailure(nameSave, nameSave.attemptedName, t) : null

  async function saveName() {
    if (saving || !trimmed || trimmed === savedName) return
    setNameSave({ phase: "saving" })
    let failure: ProjectNameSave | null = null
    try {
      const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/workspaces/:param", input.workspace.id), {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: trimmed }),
      })
      const payload = await readProjectRename(response, input.workspace.id, trimmed)
      if (!payload.ok) {
        failure = { phase: "failed", attemptedName: trimmed, code: payload.code, error: payload.error }
        return
      }
      setSavedName(trimmed); router.refresh()
    } catch {
      failure = { phase: "failed", attemptedName: trimmed }
    } finally {
      setNameSave(state => state.phase === "saving" && failure !== null ? failure : { phase: "idle" })
    }
  }
  function setFailed(kind: "archive" | "remove" | null) {
    if (kind === null) {
      setOperationPhase(current => current === "running" ? current : "idle")
      return
    }
    setOperationPhase(kind === "archive" ? "archiveFailed" : "removeFailed")
  }
  async function run(kind: "archive" | "remove") {
    if (busy) return
    setOperationPhase("running")
    try {
      const ok = kind === "archive" ? await input.onArchive() : await input.onRemove!()
      if (ok) setConfirm(null); else setFailed(kind)
    } catch { setFailed(kind) } finally { setOperationPhase(current => current === "running" ? "idle" : current) }
  }
  function saveIcon(next: Parameters<typeof writeCodevalancheStudioProjectIcon>[1]) {
    const kept = writeCodevalancheStudioProjectIcon(input.workspace.id, next)
    // The icon dialog says it in its own window; the reset button has no window, so the row says it.
    setIconFailed(!kept && next === null)
    return kept
  }
  return <div data-testid="project-settings-general" className="space-y-6">
    <div className={SETTINGS_CARD_CLASS}>
      <ProjectSettingsNameRow name={name} savedName={savedName} saving={saving} error={nameError}
        onChange={value => { setName(value); setNameSave(editProjectNameState) }} onSave={() => void saveName()} />
      <div className={PROJECT_SETTINGS_ROW}>
        <div className="min-w-0">
          <div className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.projectSettings.icon")}</div>
          {!icon ? <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.projectSettings.iconAutomatic")}</div> : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="inline-flex h-8 w-8 items-center justify-center rounded-[var(--ui-radius-md)] bg-[var(--cv-surface-hover)]">
            <CodevalancheStudioProjectIconMark icon={icon} fallbackName={savedName} size={20} />
          </span>
          <Button type="button" variant="outline" size="sm" data-testid="project-settings-choose-icon" onClick={() => setIconOpen(true)}>{t("studio.projectSettings.chooseIcon")}</Button>
          {icon ? <Button type="button" variant="ghost" size="sm" onClick={() => saveIcon(null)}>{t("studio.projectSettings.resetIcon")}</Button> : null}
        </div>
      </div>
      {iconFailed ? <p role="alert" className={ERROR}>{t("studio.projectSettings.window.iconFailed")}</p> : null}
      {(["covers", "projects"] as const).map(group => <div className={PROJECT_SETTINGS_ROW} key={group}>
        <div className={SETTINGS_ROW_LABEL_CLASS}>{t(group === "covers" ? "studio.visual.projectCover" : "studio.visual.conversationBackground")}</div>
        <Button type="button" variant="outline" size="sm" onClick={() => setVisualOpen(group)}>{t(group === "covers" ? "studio.visual.chooseCover" : "studio.visual.chooseBackground")}</Button>
      </div>)}
      {/* The row exists only where Claude can run: the trust read answers only then. */}
      {trust.trusted !== null ? <div className={PROJECT_SETTINGS_ROW} data-testid="project-settings-claude-rules-row">
        <div className="min-w-0">
          <div className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.projectSettings.window.claudeRulesTitle")}</div>
          <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.projectSettings.window.claudeRulesHint")}</div>
          {trust.failed ? <p role="alert" className="mt-1 text-platform-caption text-[var(--cv-danger)]">{t(trust.failed)}</p> : null}
        </div>
        <Switch checked={trust.trusted} aria-label={t("studio.projectSettings.window.claudeRulesTitle")} data-testid="project-settings-claude-rules"
          onCheckedChange={checked => { void trust.change(checked === true) }} />
      </div> : null}
    </div>
    <div className={SETTINGS_CARD_CLASS}>
      <div className={PROJECT_SETTINGS_ROW}>
        <div className="min-w-0">
          <div className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.projectSettings.window.archiveProject")}</div>
          <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.projectSettings.window.archiveProjectHint")}</div>
        </div>
        <Button type="button" variant="outline" size="sm" data-testid="project-settings-archive"
          onClick={() => input.agentsWorking ? setConfirm("archive") : void run("archive")}>{t("studio.projectSettings.window.archiveAction")}</Button>
      </div>
      {failed === "archive" && confirm !== "archive" ? <p role="alert" className={ERROR}>{t("studio.projectSettings.window.archiveFailed")}</p> : null}
      {input.onRemove ? <div className={PROJECT_SETTINGS_ROW}>
        <div className="min-w-0">
          <div className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.controls.confirm.removeProjectTitle")}</div>
          <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.projectSettings.window.removeHint")}</div>
        </div>
        <Button type="button" variant="outline" size="sm" data-testid="project-settings-remove" className="text-[var(--cv-danger)] hover:text-[var(--cv-danger)]"
          onClick={() => { setFailed(null); setConfirm("remove") }}>{t("studio.controls.projectMenu.remove")}</Button>
      </div> : null}
    </div>
    <ConfirmDialog open={confirm === "archive"} onOpenChange={open => { if (!busy && !open) setConfirm(null) }} testId="project-settings-archive-confirm"
      title={t("studio.projectSettings.window.archiveConfirmTitle", { name: savedName })}
      description={`${t("studio.projectSettings.window.archiveConfirmDescription")} ${t("studio.projectSettings.window.archiveConfirmAgents")}`}
      confirmLabel={t("studio.projectSettings.window.archiveAction")} destructive={false} isPending={busy}
      error={failed === "archive" ? t("studio.projectSettings.window.archiveFailed") : null} onConfirm={() => void run("archive")} />
    <ConfirmDialog open={confirm === "remove"} onOpenChange={open => { if (!busy && !open) setConfirm(null) }} testId="project-settings-remove-confirm"
      title={t("studio.projectSettings.window.removeConfirmTitle", { name: savedName })} description={t("studio.projectSettings.window.removeConfirmDescription")}
      confirmLabel={t("studio.controls.projectMenu.remove")} isPending={busy}
      error={failed === "remove" ? t("studio.projectSettings.window.removeFailed") : null} onConfirm={() => void run("remove")} />
    {visualOpen ? <VisualPicker open onOpenChange={open => { if (!open) setVisualOpen(null) }} workspaceId={input.workspace.id} group={visualOpen} /> : null}
    <CodevalancheStudioProjectIconDialog open={iconOpen} onOpenChange={setIconOpen} projectName={savedName} current={icon} onSave={saveIcon} />
  </div>
}
