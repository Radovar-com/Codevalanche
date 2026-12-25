"use client"

import { useState } from "react"
import { Pause } from "@/components/ui/icons"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { showToast } from "@/components/ui/toast"
import { formatCodevalancheStudioDateTime, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { requestCodevalancheStudioProjectsAction } from "./codevalancheStudioProjectsSettingsModel.ts"
import type { ProjectPauseRunning, TeamPause } from "./codevalancheStudioTeamModel.ts"

const WHY = {
  stopping: "studio.coordinator.pause.stopping", stop_unconfirmed: "studio.coordinator.pause.unconfirmed",
  waits_for_you: "studio.coordinator.pause.waitsForYou", started_by_you: "studio.coordinator.pause.startedByYou",
} as const satisfies Record<ProjectPauseRunning, string>

/** F04: puts the whole project on pause. No question first: nothing is lost, and Resume is where the button was. */
export function CodevalancheStudioProjectPauseButton(input: { workspaceId: string; onChanged(): void }) {
  const { t } = useCodevalancheStudioLocalization()
  const [work, setWork] = useState<"idle" | "busy">("idle")
  const pause = async () => {
    if (work === "busy") return
    setWork("busy")
    try { await requestCodevalancheStudioProjectsAction(input.workspaceId, { action: "pause_project" }); input.onChanged() }
    catch { showToast({ kind: "error", message: t("studio.coordinator.pause.pauseFailed") }) }
    finally { setWork("idle") }
  }
  return <Button type="button" variant="ghost" size="sm" data-testid="project-pause" className="shrink-0 gap-1.5" aria-busy={work === "busy" || undefined}
    title={t("studio.coordinator.pause.hint")} onClick={() => void pause()}><Pause aria-hidden className="size-4" />{t("studio.coordinator.pause.pause")}</Button>
}

/** While the project is on pause: since when, what still runs and why, and Resume, which first says what starts again. */
export function CodevalancheStudioProjectPauseNotice(input: { workspaceId: string; pause: TeamPause; onChanged(): void }) {
  const { t } = useCodevalancheStudioLocalization()
  const { pause } = input
  const [dialog, setDialog] = useState<"closed" | "asking" | "failed">("closed"), [work, setWork] = useState<"idle" | "busy">("idle")
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set())
  const resume = async () => {
    if (work === "busy") return
    setWork("busy"); setDialog(now => now === "failed" ? "asking" : now)
    try {
      // Only names still in the list: an agent stopped meanwhile is not asked about again.
      await requestCodevalancheStudioProjectsAction(input.workspaceId, { action: "resume_project", leave: pause.resumes.filter(row => left.has(row.agentId)).map(row => row.agentId) })
      setDialog("closed"); input.onChanged()
    } catch { setDialog("failed") }
    finally { setWork("idle") }
  }
  const running = [...pause.coordinatorStopping ? [{ agentId: "coordinator", title: t("studio.coordinator.title"), why: "stopping" as const }] : [], ...pause.running]
  return <>
    <Banner tone="neutral" role="status" data-testid="project-paused" icon={<Pause className="size-[var(--cv-icon)]" />} className="mx-3 mb-2" title={t("studio.coordinator.pause.title")}
      action={<Button type="button" size="sm" data-testid="project-resume" aria-busy={work === "busy" || undefined}
        onClick={() => { if (!pause.resumes.length) return void resume(); setLeft(new Set()); setDialog("asking") }}>{t("studio.coordinator.pause.resume")}</Button>}>
      <div className="grid gap-1">
        <p>{t("studio.coordinator.pause.detail", { time: formatCodevalancheStudioDateTime(new Date(pause.atMs).toISOString()) })}</p>
        {running.length ? <ul data-testid="project-paused-running" className="max-h-32 overflow-y-auto">
          {running.map(row => <li key={row.agentId} data-why={row.why}><bdi>{row.title}</bdi>{" · "}{t(WHY[row.why])}</li>)}</ul> : null}
      </div>
    </Banner>
    <ConfirmDialog open={dialog !== "closed"} onOpenChange={next => setDialog(next ? "asking" : "closed")} testId="project-resume-dialog" destructive={false} title={t("studio.coordinator.pause.resumeTitle")}
      description={t("studio.coordinator.pause.resumeDetail")} confirmLabel={t("studio.coordinator.pause.resume")} isPending={work === "busy"}
      error={dialog === "failed" ? t("studio.coordinator.pause.resumeFailed") : null} onConfirm={() => void resume()}>
      {pause.resumes.length ? <ul className="grid max-h-64 gap-1 overflow-y-auto">{pause.resumes.map(row => <li key={row.agentId}>
        <label className="ui-hover-surface flex min-h-8 min-w-0 items-center gap-2 rounded-cv-panel px-2 text-platform-label">
          <Checkbox checked={!left.has(row.agentId)} onChange={() => setLeft(now => { const next = new Set(now); if (!next.delete(row.agentId)) next.add(row.agentId); return next })} />
          <bdi className="min-w-0 truncate" title={row.title}>{row.title}</bdi></label></li>)}</ul> : null}
    </ConfirmDialog>
  </>
}
