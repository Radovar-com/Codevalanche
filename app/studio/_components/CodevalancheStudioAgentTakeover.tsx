"use client"

import { useId, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Textarea } from "@/components/ui/textarea"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import { CodevalancheProjectsClientError } from "@/lib/projects/codevalancheProjectsErrors"
import type { ProjectsStartPlanOptions } from "@/lib/projects/codevalancheProjectsView"
import { CodevalancheStudioAgentModelChoice } from "./CodevalancheStudioAgentModelChoice"
import { requestCodevalancheStudioProjectsAction } from "./codevalancheStudioProjectsSettingsModel.ts"

/** The engine refused before it stopped anything. */
/** The `take_over` route's own limit for the note (missions_teamwork.rs). */
const NOTE_MAX_CHARS = 4_000
const REFUSED: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  missions_takeover_cannot_start: "studio.coordinator.takeover.cannotStart", missions_takeover_too_long: "studio.coordinator.takeover.tooLong",
}

/**
 * F04: another agent takes over this one's work. The window says what goes along, what cannot, and with what rights;
 * the new one starts only once the old one's stop is confirmed (the engine waits, also over a restart of the app).
 * `fresh`: the same, for a conversation that is almost full; the work goes on in a new one, from a summary.
 */
export function CodevalancheStudioAgentTakeover(input: { workspaceId: string; assignmentId: string; title: string; modelId: string | null; effort: string | null; fresh?: boolean
  /** The old agent was stopped and the new one did not start: no refusal may say that it was not stopped. */
  stoppedForNothing?: boolean; onChanged(): void }) {
  const { t } = useCodevalancheStudioLocalization()
  const noteId = useId()
  const [dialog, setDialog] = useState<"closed" | "open">("closed"), [work, setWork] = useState<"idle" | "busy">("idle"), [error, setError] = useState<CodevalancheStudioLocaleKey | null>(null)
  const [models, setModels] = useState<ProjectsStartPlanOptions["models"] | null>(null)
  const [choice, setChoice] = useState<{ model: string | null; effort: string | null }>({ model: null, effort: null }), [note, setNote] = useState("")
  const picked = useRef(false)
  // Its own model and effort until the owner picks others, never a lower effort in silence.
  const own = (list: ProjectsStartPlanOptions["models"]) => { if (list.some(entry => entry.model === input.modelId)) setChoice({ model: input.modelId, effort: input.effort }) }
  const ask = () => {
    setError(null); setDialog("open"); picked.current = false
    if (models) own(models)
    requestCodevalancheStudioProjectsAction(input.workspaceId, { action: "plan_options" }, { background: true }).then(answer => {
      const list = (answer.options as ProjectsStartPlanOptions).models
      setModels(list)
      if (!picked.current) own(list)
    }, () => setError("studio.coordinator.startPlan.optionsFailed"))
  }
  const give = async () => {
    if (work === "busy" || !models) return
    // The route starts the new agent without a longer note, so the owner shortens it first; a paste is never cut.
    if ([...note.trim()].length > NOTE_MAX_CHARS) { setError("studio.coordinator.takeover.tooLong"); return }
    setWork("busy"); setError(null)
    try {
      await requestCodevalancheStudioProjectsAction(input.workspaceId, { action: "take_over", assignmentId: input.assignmentId,
        ...choice.model ? { model: choice.model } : {}, ...choice.model && choice.effort ? { effort: choice.effort } : {}, ...note.trim() ? { note: note.trim() } : {} })
      setDialog("closed")
    } catch (failure) {
      setError(failure instanceof CodevalancheProjectsClientError && REFUSED[failure.code] || "studio.coordinator.takeover.failed")
    } finally { setWork("idle"); input.onChanged() }
  }
  const action = t(input.fresh ? "studio.coordinator.takeover.freshAction" : "studio.coordinator.takeover.action")
  return <>
    <Button type="button" variant="outline" size="sm" data-testid={input.fresh ? "agent-fresh-thread" : "agent-takeover"} onClick={ask}>{action}</Button>
    <ConfirmDialog open={dialog === "open"} onOpenChange={next => setDialog(next ? "open" : "closed")} testId="agent-takeover-dialog" destructive={false} title={t(input.fresh ? "studio.coordinator.takeover.freshTitle" : "studio.coordinator.takeover.title", { title: input.title })}
      description={t("studio.coordinator.takeover.detail")} confirmLabel={action} isPending={work === "busy"} error={error ? t(input.stoppedForNothing && error === REFUSED.missions_takeover_cannot_start ? "studio.coordinator.takeover.failed" : error) : null} onConfirm={() => void give()}>
      <div className="grid gap-3 text-platform-label">
        <ul className="grid list-disc gap-1 ps-4 text-[var(--cv-fg-secondary)]"><li>{t("studio.coordinator.takeover.gets")}</li>{input.fresh ? <li>{t("studio.coordinator.takeover.freshLost")}</li> : null}<li>{t("studio.coordinator.takeover.stays")}</li><li>{t("studio.coordinator.takeover.rights")}</li></ul>
        {models ? <div className="flex min-w-0 flex-wrap gap-2"><CodevalancheStudioAgentModelChoice testId="agent-takeover" models={models} {...choice} onChange={next => { picked.current = true; setChoice(next) }} /></div>
          : error ? <Button type="button" variant="ghost" size="sm" className="justify-self-start" onClick={ask}>{t("studio.core.tryAgain")}</Button> : null}
        <label htmlFor={noteId}>{t("studio.coordinator.takeover.note")}</label>
        <Textarea id={noteId} dir="auto" rows={3} value={note} onChange={event => setNote(event.target.value)} />
      </div>
    </ConfirmDialog>
  </>
}
