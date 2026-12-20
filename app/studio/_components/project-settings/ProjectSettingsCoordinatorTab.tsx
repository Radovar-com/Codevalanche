"use client"

import { useId, useLayoutEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { ChevronDown } from "@/components/ui/icons"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { BusyIndicator } from "@/components/ui/screen-states"
import { Switch } from "@/components/ui/switch"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { SETTINGS_CARD_CLASS, SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"
import { buildStudioConversationHref } from "../codevalancheStudioConversationData.ts"
import { requestCodevalancheStudioProjectsAction, type CodevalancheProjectsConfigurationPatch, type CodevalancheProjectsSettingsView } from "../codevalancheStudioProjectsSettingsModel.ts"
import { formatCodevalancheStudioModelIdAsName } from "../codevalancheStudioResolvedModelSelection.ts"
import type { ProjectSettingsCoordinatorState } from "./codevalancheStudioProjectSettingsWindowModel.ts"
import { PROJECT_SETTINGS_ROW } from "./ProjectSettingsGeneralTab"
import { ProjectSettingsAgentDefaults } from "./ProjectSettingsAgentDefaults"
import { ProjectSettingsCheckCommands } from "./ProjectSettingsCheckCommands"

export function ProjectSettingsCoordinatorToggleRow(input: {
  state: ProjectSettingsCoordinatorState
  working: boolean
  starting: boolean
  startFailed: boolean
  onCheckedChange(checked: boolean): void
}) {
  const id = useId(), on = input.state === "on"
  const status = input.state === "none" ? t("studio.projectSettings.window.coordinatorDescription")
    : on ? input.working ? t("studio.projectSettings.window.coordinatorOnWorking") : t("studio.projectSettings.window.coordinatorOnIdle")
      : t("studio.projectSettings.window.coordinatorOffSummary")
  return <div className={PROJECT_SETTINGS_ROW}>
    <div className="min-w-0 max-w-xl">
      <label htmlFor={id} className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.projectSettings.window.coordinatorLabel")}</label>
      <div className={SETTINGS_ROW_DESCRIPTION_CLASS} data-testid="project-settings-coordinator-status">
        {on && input.working ? <span aria-hidden className="me-2 inline-block size-2 rounded-full bg-[var(--cv-accent)]" /> : null}{status}</div>
      {input.startFailed ? <p role="alert" className="mt-1 text-platform-caption text-[var(--cv-danger)]">{t("studio.projectSettings.window.coordinatorStartFailed")}</p> : null}
    </div>
    {input.starting ? <BusyIndicator label={t("studio.projectSettings.window.coordinatorStarting")} testId="project-settings-coordinator-starting"
      className="h-[var(--cv-control-sm)] w-[calc(var(--cv-u)*40)] justify-center" />
      : <Switch id={id} data-testid="project-settings-coordinator-switch" checked={on} onCheckedChange={input.onCheckedChange} />}
  </div>
}

export function ProjectSettingsCoordinatorStopDialog(input: {
  projectName: string
  open: boolean
  pending: boolean
  failed: boolean
  onOpenChange(open: boolean): void
  onConfirm(): void
}) {
  return <ConfirmDialog open={input.open} onOpenChange={value => { if (!input.pending) input.onOpenChange(value) }} testId="project-settings-coordinator-off-confirm"
    title={t("studio.hub.project.coordinatorOffTitle")} objectName={input.projectName} description={t("studio.hub.project.coordinatorOffDetail")}
    confirmLabel={t("studio.hub.project.coordinatorOffConfirm")} pendingLabel={t("studio.hub.project.coordinatorOffPending")} destructive={false}
    isPending={input.pending} error={input.failed ? t("studio.hub.project.coordinatorOffFailed") : null} onConfirm={input.onConfirm} />
}

/**
 * Coordinator (C1–C7). The switch is the only control while there is none.
 * On: what it does now, its model. Off: the settings it had, as text; nothing
 * grey, nothing blocked. Turning it off asks once and deletes nothing.
 */
export function ProjectSettingsCoordinatorTab(input: {
  workspace: { id: string; name: string }
  state: ProjectSettingsCoordinatorState
  working: boolean
  coordinatorConversationId: string | null
  view: CodevalancheProjectsSettingsView | null
  viewFailed: boolean
  onRetryView(): void
  /** Inside the coordinator's own screen the composer's model picker opens in place; elsewhere its conversation opens. */
  onChangeModel?(): void
  /** The window closes when the person is taken to the coordinator's conversation. */
  onLeave(): void
  /** Saves the coordinator's settings (its agents' model, continuing after a limit); absent: shown as text. */
  pending?: boolean
  changeConfiguration?(patch: CodevalancheProjectsConfigurationPatch): Promise<boolean | undefined> | undefined
}) {
  const router = useRouter()
  const [pending, setPending] = useState(false), [failed, setFailed] = useState<"on" | "off" | null>(null)
  const [confirmOff, setConfirmOff] = useState(false)
  const activationOwner = useRef<{ workspaceId: string } | null>(null)
  const workspaceId = input.workspace.id
  useLayoutEffect(() => {
    activationOwner.current = { workspaceId }
    return () => { activationOwner.current = null }
  }, [workspaceId])
  async function turnOn() {
    if (pending) return
    const owner = activationOwner.current
    setPending(true); setFailed(null)
    try {
      if (input.state === "none") {
        const { openProjectCoordinatorConversation } = await import("../codevalancheStudioOpenProjectCoordinator.ts")
        const conversationId = await openProjectCoordinatorConversation(workspaceId)
        if (owner?.workspaceId === workspaceId && owner === activationOwner.current) {
          input.onLeave()
          router.push(buildStudioConversationHref(workspaceId, conversationId))
        }
      } else await requestCodevalancheStudioProjectsAction(input.workspace.id, { action: "reopen_mission" })
      router.refresh()
    } catch { setFailed("on") } finally { setPending(false) }
  }
  async function turnOff() {
    if (pending) return
    setPending(true); setFailed(null)
    try {
      await requestCodevalancheStudioProjectsAction(input.workspace.id, { action: "archive" })
      setConfirmOff(false); router.refresh()
    } catch { setFailed("off") } finally { setPending(false) }
  }
  const on = input.state === "on"
  const modelName = input.view ? input.view.effectiveModelLabel ?? (input.view.effectiveModelId ? formatCodevalancheStudioModelIdAsName(input.view.effectiveModelId) : null) : null
  return <div data-testid="project-settings-coordinator" data-state={input.state} className="space-y-6">
    {input.state !== "none" && input.viewFailed ? <Banner tone="danger" actionPlacement="end" data-testid="project-settings-coordinator-read-failed"
      title={t("studio.projectSettings.window.coordinatorReadFailed")}
      action={<Button type="button" variant="outline" size="sm" onClick={input.onRetryView}>{t("studio.core.tryAgain")}</Button>} /> : null}
    <div className={SETTINGS_CARD_CLASS}>
      <ProjectSettingsCoordinatorToggleRow state={input.state} working={input.working} starting={pending && !confirmOff} startFailed={failed === "on"}
        onCheckedChange={checked => { if (checked) void turnOn(); else { setFailed(null); setConfirmOff(true) } }} />
      {input.state !== "none" && modelName ? <div className={PROJECT_SETTINGS_ROW} data-testid="project-settings-coordinator-model">
        <div className="min-w-0">
          <div className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.projectSettings.window.coordinatorModel")}</div>
          {on ? <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.projectSettings.window.coordinatorModelHint")}</div> : null}
        </div>
        {on ? input.onChangeModel
          ? <Button type="button" variant="outline" size="sm" className="gap-2" aria-label={`${t("studio.projectSettings.window.coordinatorModelChange")}: ${modelName}`} onClick={input.onChangeModel}>
            <bdi>{modelName}</bdi><ChevronDown aria-hidden className="size-[var(--cv-icon)]" /></Button>
          : input.coordinatorConversationId ? <Button asChild variant="outline" size="sm" className="gap-2">
            <a href={buildStudioConversationHref(input.workspace.id, input.coordinatorConversationId)} onClick={input.onLeave}
              aria-label={`${t("studio.projectSettings.window.coordinatorModelChange")}: ${modelName}`}><bdi>{modelName}</bdi><ChevronDown aria-hidden className="size-[var(--cv-icon)]" /></a></Button>
            : <span className="text-platform-caption"><bdi>{modelName}</bdi></span>
          : <span className="text-platform-caption text-[var(--cv-fg-secondary)]"><bdi>{modelName}</bdi></span>}
      </div> : null}
      {input.state !== "none" && input.view?.configuration ? <ProjectSettingsAgentDefaults configuration={input.view.configuration}
        editable={on && !!input.changeConfiguration} pending={input.pending === true}
        changeConfiguration={patch => input.changeConfiguration?.(patch)} /> : null}
      {input.state !== "none" && input.view?.configuration?.checks?.length ? <ProjectSettingsCheckCommands workspaceId={input.workspace.id}
        checks={input.view.configuration.checks} onChanged={() => { input.onRetryView(); router.refresh() }} /> : null}
    </div>
    <ProjectSettingsCoordinatorStopDialog projectName={input.workspace.name} open={confirmOff} pending={pending} failed={failed === "off"}
      onOpenChange={setConfirmOff} onConfirm={() => void turnOff()} />
  </div>
}
