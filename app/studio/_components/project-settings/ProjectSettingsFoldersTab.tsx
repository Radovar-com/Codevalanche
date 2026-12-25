"use client"

import { useMemo, useState } from "react"
import { Folder } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { BusyIndicator } from "@/components/ui/screen-states"
import { StatusPill } from "@/components/ui/status"
import { pickCodevalancheDesktopWorkspaceFolderFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { SETTINGS_CARD_CLASS, SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"
import { readCodevalancheStudioProjectFolders, writeCodevalancheStudioProjectFolders } from "../codevalancheStudioProjectFolders.ts"
import type { CodevalancheProjectsConfiguration, CodevalancheProjectsConfigurationPatch } from "../codevalancheStudioProjectsSettingsModel.ts"
import { mergeProjectSettingsFolders, projectSettingsFolderRefusal, canAddProjectSettingsFolder,
  type ProjectSettingsCoordinatorState } from "./codevalancheStudioProjectSettingsWindowModel.ts"
import { PROJECT_SETTINGS_ROW } from "./ProjectSettingsGeneralTab"

import { ProjectSettingsWorktrees } from "./ProjectSettingsWorktrees"

type Notice = { kind: "addFailed" | "saveFailed" | "limit" } | { kind: "already"; folder: string }

/**
 * Folders (F1–F3): one list, Principal first. The folders are also the
 * coordinator's permission: inside them it works freely, outside it asks.
 * Every change is written to the project's list and, while a coordinator is
 * on, to its own list too, so the two can never drift apart again.
 */
export function ProjectSettingsFoldersTab(input: {
  workspace: { id: string; rootDir?: string | null }
  coordinator: ProjectSettingsCoordinatorState
  configuration: CodevalancheProjectsConfiguration | undefined
  pending: boolean
  changeConfiguration(patch: CodevalancheProjectsConfigurationPatch): Promise<boolean | undefined> | undefined
}) {
  const [projectFolders, setProjectFolders] = useState(() => readCodevalancheStudioProjectFolders(input.workspace.id))
  const [picking, setPicking] = useState(false), [notice, setNotice] = useState<Notice | null>(null)
  const merged = useMemo(() => mergeProjectSettingsFolders({ principal: input.workspace.rootDir, project: projectFolders,
    mission: input.configuration?.preapprovedFolderPaths ?? [] }), [input.workspace.rootDir, projectFolders, input.configuration?.preapprovedFolderPaths])
  const canPick = typeof (globalThis as { codevalancheDesktop?: { pickWorkspaceFolder?: unknown } }).codevalancheDesktop?.pickWorkspaceFolder === "function"
  // A folder is added to the coordinator's own list only while it is on; removing one always reaches that list.
  const writesCoordinator = input.coordinator === "on" && !!input.configuration
  async function save(next: string[]) {
    if (!writeCodevalancheStudioProjectFolders(input.workspace.id, next)) { setNotice({ kind: "saveFailed" }); return false }
    setProjectFolders(next)
    if (writesCoordinator && await input.changeConfiguration({ preapprovedFolderPaths: next }) === false) { setNotice({ kind: "saveFailed" }); return false }
    return true
  }
  // The list is also the coordinator's permission: a folder is shown as removed only once the coordinator no longer has it.
  async function remove(folder: string) {
    setNotice(null)
    if (input.coordinator !== "none" && !input.configuration) { setNotice({ kind: "saveFailed" }); return }
    const next = merged.added.filter(value => value !== folder), mission = input.configuration?.preapprovedFolderPaths ?? []
    const kept = mission.filter(value => projectSettingsFolderRefusal(value, { principal: folder, added: [] }) !== "already")
    if (writesCoordinator || kept.length < mission.length) {
      const saved = await input.changeConfiguration({ preapprovedFolderPaths: writesCoordinator ? next : kept })
      if (saved !== true) { if (saved === false) setNotice({ kind: "saveFailed" }); return }
    }
    if (!writeCodevalancheStudioProjectFolders(input.workspace.id, next)) { setNotice({ kind: "saveFailed" }); return }
    setProjectFolders(next)
  }
  async function add() {
    if (picking || input.pending) return
    setNotice(null); setPicking(true)
    try {
      const result = await pickCodevalancheDesktopWorkspaceFolderFromGlobal()
      if (result.canceled) return
      if (!result.ok || !result.path) { setNotice({ kind: "addFailed" }); return }
      const refusal = projectSettingsFolderRefusal(result.path, merged)
      if (refusal === "already") { setNotice({ kind: "already", folder: result.path }); return }
      if (refusal === "limit") { setNotice({ kind: "limit" }); return }
      await save([...merged.added, result.path])
    } catch { setNotice({ kind: "addFailed" }) } finally { setPicking(false) }
  }
  const atLimit = !canAddProjectSettingsFolder(merged.added)
  return <div data-testid="project-settings-folders" className="space-y-6">
    <div className={SETTINGS_CARD_CLASS}>
      <div className={PROJECT_SETTINGS_ROW}>
        <div className="min-w-0">
          <div className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.projectSettings.window.foldersTitle")}</div>
          <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.projectSettings.window.foldersHint")}</div>
        </div>
        {picking ? <BusyIndicator label={t("studio.core.loading")} />
          : canPick && !atLimit && !input.pending ? <Button type="button" variant="outline" size="sm" data-testid="project-settings-add-folder" onClick={() => void add()}>{t("studio.core.addFolder")}</Button> : null}
      </div>
      {notice ? <p role="alert" data-testid="project-settings-folders-notice" className="px-4 pb-3 text-platform-caption text-[var(--cv-danger)]">
        {notice.kind === "already" ? t("studio.projectSettings.window.folderAlready", { folder: notice.folder })
          : notice.kind === "limit" ? t("studio.projectSettings.window.folderLimit")
            : notice.kind === "saveFailed" ? t("studio.projectSettings.window.foldersSaveFailed") : t("studio.projectSettings.window.folderAddFailed")}</p> : null}
      <ul className="min-w-0" data-testid="project-settings-folder-list">
        {merged.principal ? <ProjectSettingsFolderRow folder={merged.principal} principal /> : null}
        {merged.added.map(folder => <ProjectSettingsFolderRow key={folder} folder={folder} onRemove={input.pending ? undefined : () => void remove(folder)} />)}
      </ul>
      {atLimit ? <p data-testid="project-settings-folders-limit" className="border-t border-[var(--cv-border-subtle)] px-4 py-3 text-platform-caption text-[var(--cv-fg-secondary)]">{t("studio.projectSettings.window.folderLimit")}</p> : null}
    </div>
    {Array.isArray(input.configuration?.agentEnvNames) ? <ProjectSettingsWorktrees workspaceId={input.workspace.id} configuration={input.configuration!} pending={input.pending} changeConfiguration={input.changeConfiguration} /> : null}
  </div>
}

export function ProjectSettingsFolderRow(input: { folder: string; principal?: boolean; onRemove?(): void }) {
  return <li data-testid="project-settings-folder" className="flex min-w-0 items-center justify-between gap-3 border-t border-[var(--cv-border-subtle)] px-4 py-2">
    <div className="flex min-w-0 items-center gap-3">
      <Folder aria-hidden className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
      <p className="min-w-0 truncate text-platform-caption" title={input.folder}><bdi dir="ltr">{input.folder}</bdi></p>
      {input.principal ? <StatusPill tone="neutral">{t("studio.projectSettings.window.folderPrincipal")}</StatusPill> : null}
    </div>
    {!input.principal && input.onRemove ? <Button type="button" variant="ghost" size="sm" aria-label={`${t("studio.projectSettings.window.folderRemove")}: ${input.folder}`}
      onClick={input.onRemove}>{t("studio.projectSettings.window.folderRemove")}</Button> : null}
  </li>
}
