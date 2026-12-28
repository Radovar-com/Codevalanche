"use client"

import type { ProjectCommand } from "../../../lib/generated/contracts/workspace-routes/project-commands.ts"
import type { ProjectViewMap } from "../../../lib/generated/contracts/workspace-routes/project-views.ts"
import { useEffect, useRef, useState, type RefObject } from "react"
import { Button } from "@/components/ui/button"
import { Banner } from "@/components/ui/banner"
import { formatCodevalancheStudioDateTime, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"
import { fetchCodevalancheStudioProjectsView, requestCodevalancheStudioProjectsAction } from "./codevalancheStudioProjectsSettingsModel"

type View = ProjectViewMap["project_commands"]
type Target = View["commands"][number]
type Receipt = NonNullable<View["last"]>
type CommandContext = { workspaceId: string; scope: string; editor: RefObject<HTMLTextAreaElement | null> }

// The composer outlives the dialog. Keep only the acknowledgement until its
// matching result is read, including a refusal that arrived while closed.
const pending = new WeakMap<CommandContext["editor"], { scope: string; ack: Promise<string | null> }>()

function Result({ receipt }: { receipt: Receipt }) {
  const { t } = useCodevalancheStudioLocalization()
  const { status, exitCode } = receipt
  const code = typeof exitCode === "number" && Number.isSafeInteger(exitCode) ? exitCode : null
  const outcome = status === "done" ? code === null ? "inconclusive" : code === 0 ? "done" : "failed" : status
  return <div role="status" className="grid gap-1">
    <span>{receipt.stoppedBeforeStart ? t("studio.steps.status.stopped")
      : receipt.timedOut ? t("studio.git.check.timedOut") : t(`studio.steps.status.${outcome}`)}</span>
    {receipt.stoppedBeforeStart ? <span>{t("studio.core.queuedFollowUpStateFailed")}</span>
      : code !== null && (status === "done" || status === "failed") ?
        <span>{t("studio.steps.exitCode", { code: String(code) })}</span> : null}
  </div>
}

function Details({ target }: { target: Target }) {
  const { t } = useCodevalancheStudioLocalization()
  return <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
    <code dir="ltr" className="block whitespace-pre-wrap text-[var(--cv-fg)]">{target.command}</code>
    <p dir="ltr">{target.cwd}</p>
    <p>{t("studio.remaining.gitBranch")} · <bdi dir="ltr">{target.branch || target.commit?.slice(0, 12) || "—"}</bdi>
      {" · "}{t("studio.projectSettings.window.tabCoordinator")} · {t(target.approvedBy === "mode" ? "studio.projectCommands.mode" : "studio.projectCommands.owner")}</p>
  </div>
}

export function ProjectCommands({ workspaceId, scope, editor }: CommandContext) {
  const { t } = useCodevalancheStudioLocalization()
  const [view, setView] = useState<View>()
  const [selected, select] = useState<Target>()
  const [failed, fail] = useState(false)
  const [revision, reload] = useState(0)
  const sending = useRef(false)
  const running = view?.last?.status === "running"
  useEffect(() => {
    const controller = new AbortController()
    async function read() {
      try {
        const request = pending.get(editor)
        const expected = request?.scope === scope ? await request.ack : undefined
        if (controller.signal.aborted) return
        if (expected === null) throw new Error()
        const value = await fetchCodevalancheStudioProjectsView(workspaceId, "project_commands",
          running ? { statusOnly: "1" } : {}, controller.signal)
        if (controller.signal.aborted || pending.get(editor) !== request) return
        if (!Array.isArray(value.commands) || value.commands.some(c => c.workspace !== workspaceId) ||
            (value.last && (value.last.target.workspace !== workspaceId || !value.last.id ||
              !["running", "stopped", "failed", "done"].includes(value.last.status))) ||
            (expected && value.last?.id !== expected)) throw new Error()
        if (expected && !running && value.last?.status !== "running") pending.delete(editor)
        sending.current = false
        setView(value)
      } catch {
        if (!controller.signal.aborted) fail(true)
      }
    }
    if (failed) return
    const cancel = running ? startVisibleCompletionScheduledBrowserPoll(read, 1500) : undefined
    if (!running) void read()
    return () => { controller.abort(); cancel?.() }
  }, [workspaceId, scope, editor, revision, running, failed])

  function submit(body: ProjectCommand) {
    if (sending.current) return
    sending.current = true
    select(undefined)
    const ack = requestCodevalancheStudioProjectsAction(workspaceId, { ...body, confirmed: true })
      .then(reply => typeof reply.commandId === "string" ? reply.commandId : null)
      .catch(() => null)
    pending.set(editor, { scope, ack })
    setView(undefined)
    reload(n => n + 1)
  }

  if (failed) return <Banner tone="warning" actionPlacement="end" title={t("studio.projectCommands.unavailable")}
    action={<Button type="button" size="sm" variant="outline" data-testid="project-command-reload"
      onClick={() => {
        if (pending.get(editor)?.scope === scope) pending.delete(editor)
        setView(undefined); select(undefined); fail(false)
      }}>{t("studio.core.refresh")}</Button>} />
  if (!view) return <p role="status" className="text-platform-caption">{t("studio.core.loading")}</p>
  if (!view.last && !view.commands.length) return null
  return <section className="grid min-w-0 gap-3 border-b pb-4 text-platform-caption text-[var(--cv-fg-secondary)]">
    <strong className="text-platform-body text-[var(--cv-fg)]">{t("studio.projectCommands.direct")}</strong>
    {view.last && !selected ? <div className="grid gap-1 rounded-[var(--cv-radius-panel)] border p-3">
      <div className="flex items-center justify-between gap-2">
        <Result receipt={view.last} />
        {view.last.startedAtMs ? <time>{formatCodevalancheStudioDateTime(view.last.startedAtMs)}</time> : null}
        {running ? <Button type="button" variant="outline" size="sm" data-testid="project-command-stop"
          onClick={() => view.last && submit({ action: "stop_project_command", runId: view.last.id })}>{t("studio.decisions.stop")}</Button> : null}
      </div>
      <Details target={view.last.target} />
    </div> : null}
    {selected ? <>
      <Details target={selected} />
      <p>{t("studio.projectCommands.confirm")}</p>
      <div className="flex gap-2">
        <Button type="button" variant="outline" className="flex-1" data-testid="project-command-cancel"
          onClick={() => select(undefined)}>{t("studio.core.cancel")}</Button>
        <Button type="button" className="flex-1" data-testid="project-command-run"
          onClick={() => void submit({ action: "run_project_command", expected: selected, previousId: view.last?.id })}>
          {t("studio.remaining.runNow")}
        </Button>
      </div>
    </> : !running ? view.commands.map(target => <div key={`${target.id}:${target.revision ?? ""}`} className="flex items-center justify-between gap-2">
      <Details target={target} />
      <Button type="button" variant="outline" size="sm" data-testid="project-command-review"
        aria-label={`${t("studio.runCard.review")} · ${target.command} · ${target.cwd}`}
        onClick={() => select(target)}>{t("studio.runCard.review")}</Button>
    </div>) : null}
  </section>
}
