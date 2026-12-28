"use client"

import { lazy, Suspense, useEffect, useId, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { ChartColumn as BarChart3, Brain, FolderOpen, Network, Settings, X  } from "@/components/ui/icons"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { SideTabs } from "@/components/ui/side-tabs"
import { Switch } from "@/components/ui/switch"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { SETTINGS_PAGE_TITLE_CLASS, SETTINGS_WINDOW_HEADER_CLASS } from "@/lib/ui/settings-layout-styles"
import { cn } from "@/lib/utils"
import type { ProjectsCoordinatorSummary } from "@/lib/projects/codevalancheProjectsCoordinatorSummary.ts"
import { isSidebarGoalRunning } from "../codevalancheStudioSidebarCardModel.ts"
import { useCodevalancheStudioProjectsSettings } from "../useCodevalancheStudioProjectsSettings.ts"
import { CodevalancheStudioPanelBoundary } from "../CodevalancheStudioPanelBoundary"
import { archiveCodevalancheStudioProject } from "./codevalancheStudioArchiveProject.ts"
import { PROJECT_SETTINGS_TAB_LABELS, projectSettingsTabs, projectSettingsVisibleTab, readProjectSettingsCoordinatorState, type ProjectSettingsTab } from "./codevalancheStudioProjectSettingsWindowModel.ts"
import { useCodevalancheStudioProjectSettingsMigration } from "./useCodevalancheStudioProjectSettingsMigration.ts"

// The window's frame is part of the first screen; what a tab shows comes when the person opens it.
const ProjectSettingsGeneralTab = lazy(() => import("./ProjectSettingsGeneralTab").then(module => ({ default: module.ProjectSettingsGeneralTab })))
const ProjectSettingsCoordinatorTab = lazy(() => import("./ProjectSettingsCoordinatorTab").then(module => ({ default: module.ProjectSettingsCoordinatorTab })))
const ProjectSettingsFoldersTab = lazy(() => import("./ProjectSettingsFoldersTab").then(module => ({ default: module.ProjectSettingsFoldersTab })))
const CodevalancheStudioProjectsMemory = lazy(() => import("../CodevalancheStudioProjectsMemory.tsx").then(module => ({ default: module.CodevalancheStudioProjectsMemory })))
const CodevalancheStudioProjectUsageContents = lazy(() => import("../CodevalancheStudioProjectSettingsUsage").then(module => ({ default: module.CodevalancheStudioProjectUsageContents })))

export type ProjectSettingsWindowWorkspace = { id: string; name: string; rootDir?: string | null; coordinatorSummary?: ProjectsCoordinatorSummary | null }

const ICONS: Record<ProjectSettingsTab, typeof Settings> = { general: Settings, coordinator: Network, folders: FolderOpen, memory: Brain, usage: BarChart3 }

/**
 * The one "Project settings" window (owner, approved 10 Nov 2026). It replaces
 * the small project settings dialog and, once the parity list is done, the
 * mission settings window. Today's Missions screen keeps its own window until
 * the owner says "da".
 */
export function CodevalancheStudioProjectSettingsWindow(input: {
  workspace: ProjectSettingsWindowWorkspace
  open: boolean
  onOpenChange(open: boolean): void
  initialTab?: ProjectSettingsTab
  /** Already-confirmed removal (the window asks once itself). */
  onDelete?(): Promise<boolean>
  onChangeCoordinatorModel?(): void
}) {
  const dialog = useRef<HTMLDivElement>(null)
  return <Dialog open={input.open} onOpenChange={input.onOpenChange}>
    <DialogContent ref={dialog} tabIndex={-1} showCloseButton={false} data-testid="project-settings-window"
      onOpenAutoFocus={event => { event.preventDefault(); dialog.current?.focus({ preventScroll: true }) }}
      className="flex h-[min(860px,calc(100dvh-96px))] w-[min(1100px,calc(100vw-48px))] min-h-0 max-w-none flex-col gap-0 overflow-hidden rounded-2xl p-0 outline-none sm:max-w-none">
      <DialogTitle className="sr-only">{t("studio.projectSettings.title")}</DialogTitle>
      <DialogDescription className="sr-only">{input.workspace.name}</DialogDescription>
      {input.open ? <WindowBody {...input} /> : null}
    </DialogContent>
  </Dialog>
}

function WindowBody(input: Parameters<typeof CodevalancheStudioProjectSettingsWindow>[0]) {
  const router = useRouter(), id = useId()
  const summary = input.workspace.coordinatorSummary ?? null
  const coordinator = readProjectSettingsCoordinatorState(summary)
  const [requested, setRequested] = useState<ProjectSettingsTab | undefined>(input.initialTab)
  const tab = projectSettingsVisibleTab(requested, coordinator)
  // The coordinator's settings are read when the window opens; "Try again" reads them once more.
  const [retrying, setRetrying] = useState(false)
  const settings = useCodevalancheStudioProjectsSettings(input.workspace.id, coordinator !== "none" && !retrying)
  useEffect(() => { if (retrying) setRetrying(false) }, [retrying])
  useCodevalancheStudioProjectSettingsMigration({ workspaceId: input.workspace.id, coordinatorConversationId: summary?.coordinatorConversationId ?? null, settings })
  const coordinatorConversationId = summary?.coordinatorConversationId ?? settings.view?.coordinatorConversationId ?? null
  const working = isSidebarGoalRunning(summary)
  async function archive() {
    if (!await archiveCodevalancheStudioProject({ workspaceId: input.workspace.id, coordinatorOn: coordinator === "on" })) return false
    input.onOpenChange(false); router.refresh()
    return true
  }
  const tabs = projectSettingsTabs(coordinator)
  return <div className="grid h-full min-h-0 grid-cols-1 grid-rows-[auto_auto_minmax(0,1fr)] overflow-hidden bg-[var(--cv-surface)] sm:grid-cols-[220px_minmax(0,1fr)] sm:grid-rows-[auto_minmax(0,1fr)]">
    <SideTabs testId="project-settings-tabs" ariaLabel={t("studio.projectSettings.title")} value={tab} onValueChange={setRequested}
      options={tabs.map(value => { const Icon = ICONS[value]; return { value, label: t(PROJECT_SETTINGS_TAB_LABELS[value]), icon: <Icon />, id: `${id}-${value}`, controls: `${id}-${value}-panel`, testId: `project-settings-tab-${value}` } })} />
    <header className={cn(SETTINGS_WINDOW_HEADER_CLASS, "row-start-1")}>
      <span aria-hidden className="text-platform-body font-semibold">{t("studio.projectSettings.title")}</span>
      <DialogClose asChild><Button type="button" variant="ghost" size="icon-sm" aria-label={t("studio.core.close")} data-testid="project-settings-close">
        <X aria-hidden className="size-[var(--cv-icon)]" />
      </Button></DialogClose>
    </header>
    <section className={cn("relative min-h-0 min-w-0", tab === "memory" ? "flex flex-col overflow-hidden" : "overflow-y-auto")}>
      <div role="tabpanel" id={`${id}-${tab}-panel`} aria-labelledby={`${id}-${tab}`} data-testid={`project-settings-panel-${tab}`}
        className={cn("mx-auto flex w-full max-w-[calc(var(--cv-u)*880)] flex-col gap-6 px-4 pt-4 sm:px-8", tab === "memory" ? "h-full min-h-0 pb-4" : "min-h-full pb-8")}>
        <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{t(PROJECT_SETTINGS_TAB_LABELS[tab])}</h2>
        {settings.view?.configuration?.unreadable === true ? <Banner tone="warning" data-testid="project-settings-unreadable">
          {t("studio.projects.settings.unreadableNotice")}</Banner> : null}
        <CodevalancheStudioPanelBoundary name="project-settings-tab" resetKey={tab}><Suspense fallback={null}>{tab === "general" ? <ProjectSettingsGeneralTab workspace={input.workspace} agentsWorking={working} onArchive={archive} onRemove={input.onDelete
          ? async () => { const ok = await input.onDelete!(); if (ok) input.onOpenChange(false); return ok } : undefined} />
          : tab === "coordinator" ? <ProjectSettingsCoordinatorTab workspace={input.workspace} state={coordinator} working={working} coordinatorConversationId={coordinatorConversationId}
            view={settings.view} viewFailed={settings.failed || settings.authorizationFailed} onRetryView={() => setRetrying(true)}
            onChangeModel={input.onChangeCoordinatorModel ? () => { input.onOpenChange(false); input.onChangeCoordinatorModel!() } : undefined} onLeave={() => input.onOpenChange(false)}
            pending={settings.pending} changeConfiguration={settings.changeConfiguration} />
            : tab === "folders" ? <ProjectSettingsFoldersTab workspace={input.workspace} coordinator={coordinator} configuration={settings.view?.configuration} pending={settings.pending} changeConfiguration={settings.changeConfiguration} />
              : tab === "memory" && coordinatorConversationId ? <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
                <CodevalancheStudioProjectsMemory workspaceId={input.workspace.id} conversationId={coordinatorConversationId} enabled onAuthorizationFailure={settings.rejectAuthorization} /></div>
                : tab === "usage" ? <div data-testid="project-settings-usage-panel" className="text-platform-body text-[var(--cv-fg-secondary)]">
                  <CodevalancheStudioProjectUsageContents key={input.workspace.id} workspaceId={input.workspace.id} onAuthorizationFailure={settings.rejectAuthorization} showPlanLimits={false} /></div> : null}</Suspense></CodevalancheStudioPanelBoundary>
      </div>
    </section>
    {/* n10 F3-V3: a save over settings that cannot be read replaces them; the owner confirms it first. */}
    <ConfirmDialog open={settings.reset.asking} onOpenChange={value => { if (!value) settings.reset.cancel() }} testId="project-settings-reset-unreadable-confirm"
      title={t("studio.projectSettings.title")} objectName={input.workspace.name} description={t("studio.projects.settings.resetUnreadableBody")}
      confirmLabel={t("studio.projects.settings.resetUnreadableConfirm")} destructive={false} isPending={settings.pending}
      onConfirm={() => void settings.reset.confirm()}>
      {/* RV2-F3-V3-0002 N2: the value this reset saves for "continue after the limit", changeable before confirming. */}
      <div className="flex min-w-0 items-center justify-between gap-3 rounded-md border border-[var(--cv-border-subtle)] px-3 py-2">
        <label htmlFor={`${id}-reset-resume`} className="min-w-0 text-sm text-[var(--cv-fg)]">{t("studio.projectSettings.window.resumeAfterLimit")}</label>
        <Switch id={`${id}-reset-resume`} data-testid="project-settings-reset-resume-switch" checked={settings.reset.resume}
          onCheckedChange={checked => settings.reset.setResume(checked === true)} />
      </div>
    </ConfirmDialog>
  </div>
}
