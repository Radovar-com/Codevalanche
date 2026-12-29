"use client"
import { readProjectRename } from "../../../lib/generated/contracts/workspace-routes/project-reads.ts"
import { limitTypedWorkspaceName } from "../../../lib/codevalanche/workspace/workspaceTextLimits.ts"

import { useEffect, useId, useState, type ReactNode } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_ROW_DESCRIPTION_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from "@/lib/ui/settings-layout-styles"
import { formatCodevalancheStudioProjectRenameFailure } from "./codevalancheStudioFailureMessage.ts"
import { writeCodevalancheStudioProjectIcon } from "./codevalancheStudioProjectIcons.ts"
import { CodevalancheStudioProjectIconMark, useCodevalancheStudioProjectIcon } from "./CodevalancheStudioProjectIcon"
import { CodevalancheStudioProjectIconDialog } from "./CodevalancheStudioProjectIconDialog"
import { useCodevalancheStudioClaudeSettingsTrust } from "./useCodevalancheStudioClaudeSettingsTrust.ts"
import { VisualPicker } from "./CodevalancheStudioVisualPicker"
import { CodevalancheStudioProjectSettingsUsage } from "./CodevalancheStudioProjectSettingsUsage"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

const ROW = "flex min-w-0 flex-col gap-3 border-t border-[var(--cv-border-subtle)] px-4 py-3 first:border-t-0 sm:flex-row sm:items-center sm:justify-between"

/**
 * Project settings (Maintainer, 30 Oct 2026): one card of rows, the same in the
 * project's own dialog and in Settings > Projects. Name, icon, whether Claude
 * may use the rules saved in the project folder, the project's coordinator,
 * and removal. A row whose action this place cannot offer is left out.
 */
export function CodevalancheStudioProjectSettingsBody(input: {
  workspace: { id: string; name: string }
  onOpenCoordinatorSettings?(): void
  /** Coordinator projects (owner, 9 Nov 2026): the Coordinator switch takes this row's place. */
  renderCoordinatorRow?(rowClassName: string): ReactNode
  onRemove?(): void
}) {
  const { t } = useCodevalancheStudioLocalization()
  const router = useRouter()
  const nameId = useId()
  const [name, setName] = useState(input.workspace.name)
  const [savedName, setSavedName] = useState(input.workspace.name)
  const [saving, setSaving] = useState(false)
  const [nameError, setNameError] = useState<{ attemptedName: string; code?: string; error?: string } | null>(null)
  const [iconOpen, setIconOpen] = useState(false)
  const [visualOpen, setVisualOpen] = useState<"covers" | "projects" | null>(null)
  const icon = useCodevalancheStudioProjectIcon(input.workspace.id)
  const trust = useCodevalancheStudioClaudeSettingsTrust(input.workspace.id, true)
  useEffect(() => { setName(input.workspace.name); setSavedName(input.workspace.name); setNameError(null) }, [input.workspace.id, input.workspace.name])
  const trimmed = name.trim()
  async function saveName() {
    if (saving || !trimmed || trimmed === savedName) return
    setSaving(true); setNameError(null)
    try {
      const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/workspaces/:param", input.workspace.id), {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: trimmed }),
      })
      const payload = await readProjectRename(response, input.workspace.id, trimmed)
      if (!payload.ok) { setNameError({ attemptedName: trimmed, code: payload.code, error: payload.error }); return }
      setSavedName(trimmed)
      router.refresh()
    } catch {
      setNameError({ attemptedName: trimmed })
    } finally { setSaving(false) }
  }
  return <div data-testid="project-settings-body" className="space-y-6">
    <div className={SETTINGS_CARD_CLASS}>
      <div className={ROW}>
        <label htmlFor={nameId} className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.projectSettings.name")}</label>
        <form className="flex min-w-0 items-center gap-2 sm:w-[calc(var(--cv-u)*288)]" onSubmit={event => { event.preventDefault(); void saveName() }}>
          <Input id={nameId} data-testid="project-settings-name" value={name} onChange={event => { setName(limitTypedWorkspaceName(event.target)); setNameError(null) }} />
          {trimmed && trimmed !== savedName ? <Button type="submit" size="sm" disabled={saving}>{t("studio.core.save")}</Button> : null}
        </form>
      </div>
      {nameError ? <p role="alert" className="px-4 pb-3 text-platform-caption text-[var(--cv-danger)]">{formatCodevalancheStudioProjectRenameFailure(nameError, nameError.attemptedName, t)}</p> : null}
      <div className={ROW}>
        <div className="min-w-0">
          <div className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.projectSettings.icon")}</div>
          {!icon ? <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.projectSettings.iconAutomatic")}</div> : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="inline-flex h-8 w-8 items-center justify-center rounded-[var(--ui-radius-md)] bg-[var(--cv-surface-hover)]">
            <CodevalancheStudioProjectIconMark icon={icon} fallbackName={input.workspace.name} size={20} />
          </span>
          <Button type="button" variant="outline" size="sm" data-testid="project-settings-choose-icon" onClick={() => setIconOpen(true)}>
            {t("studio.projectSettings.chooseIcon")}</Button>
          {icon ? <Button type="button" variant="ghost" size="sm" onClick={() => writeCodevalancheStudioProjectIcon(input.workspace.id, null)}>
            {t("studio.projectSettings.resetIcon")}</Button> : null}
        </div>
      </div>
      {(["covers", "projects"] as const).map(group => <div className={ROW} key={group}>
        <div className={SETTINGS_ROW_LABEL_CLASS}>{t(group === "covers" ? "studio.visual.projectCover" : "studio.visual.conversationBackground")}</div>
        <Button type="button" variant="outline" size="sm" onClick={() => setVisualOpen(group)}>{t(group === "covers" ? "studio.visual.chooseCover" : "studio.visual.chooseBackground")}</Button>
      </div>)}
      {trust.trusted !== null ? <div className={ROW}>
        <div className="min-w-0">
          <div className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.projectSettings.claudeRules")}</div>
          <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.projectSettings.claudeRulesHint")}</div>
          {trust.failed ? <p role="alert" className="mt-1 text-platform-caption text-[var(--cv-danger)]">{t(trust.failed)}</p> : null}
        </div>
        <Switch checked={trust.trusted} aria-label={t("studio.projectSettings.claudeRules")} data-testid="project-settings-claude-rules"
          onCheckedChange={checked => { void trust.change(checked === true) }} />
      </div> : null}
      {input.renderCoordinatorRow ? input.renderCoordinatorRow(ROW) : input.onOpenCoordinatorSettings ? <div className={ROW}>
        <div className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.coordinator.title")}</div>
        <Button type="button" variant="outline" size="sm" onClick={input.onOpenCoordinatorSettings}>{t("studio.projectSettings.coordinatorOpen")}</Button>
      </div> : null}
    </div>
    <CodevalancheStudioProjectSettingsUsage key={input.workspace.id} workspaceId={input.workspace.id} />
    {input.onRemove ? <div className={SETTINGS_CARD_CLASS}>
      <div className={ROW}>
        <div className="min-w-0">
          <div className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.controls.confirm.removeProjectTitle")}</div>
          <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.controls.confirm.removeProjectDescription")}</div>
        </div>
        <Button type="button" variant="outline" size="sm" className="text-[var(--cv-danger)] hover:text-[var(--cv-danger)]" onClick={input.onRemove}>
          {t("studio.controls.projectMenu.remove")}</Button>
      </div>
    </div> : null}
    {visualOpen ? <VisualPicker open onOpenChange={open => { if (!open) setVisualOpen(null) }} workspaceId={input.workspace.id} group={visualOpen} /> : null}
    <CodevalancheStudioProjectIconDialog open={iconOpen} onOpenChange={setIconOpen} projectName={savedName} current={icon}
      onSave={next => writeCodevalancheStudioProjectIcon(input.workspace.id, next)} />
  </div>
}
