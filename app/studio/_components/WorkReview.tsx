"use client"

import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { ListChecks } from "@/components/ui/icons"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { loadCodevalancheAgentRunSteps, useCodevalancheAgentRunSteps } from "./codevalancheAgentRunStepsStore"
import { Checkbox } from "@/components/ui/checkbox"
import { priorChecks, rememberChecks, reviewCommands, workChecks } from "./workChecks"
import { restoreChecks, saveChecks, selectionScope } from "./workCheckHistory"
import { WorkComparison, verdict } from "./WorkComparison"

type Props = { scope?: string; createdAt?: string | null; runId: string; paths: string[]; prepare: (request: string) => boolean }

export function WorkReview(props: Props) {
  const [open, setOpen] = useState(false)
  return <>
    <Button type="button" size="sm" variant="ghost" data-testid="work-review-open"
      className="shrink-0 gap-1 text-platform-caption" onClick={() => setOpen(true)}>
      <ListChecks aria-hidden="true" className="size-[var(--cv-icon)]" />
      {t("studio.workReview.title")}
    </Button>
    {open ? <ReviewSheet key={JSON.stringify([props.scope,props.runId])} {...props} close={() => setOpen(false)} /> : null}
  </>
}

function ReviewSheet({ runId, scope, createdAt, paths, prepare, close }: Props & { close: () => void }) {
  const view = useCodevalancheAgentRunSteps(runId)
  const [cannotWrite, setCannotWrite] = useState(false)
  const [inspectTests, setInspectTests] = useState(false)
  const placed = useRef(false)
  useEffect(() => { void loadCodevalancheAgentRunSteps(runId, { runOver: true }) }, [runId])
  const snapshot = view.nativeSettlement ?? view.snapshot
  const result = workChecks(runId, snapshot)
  const rows = reviewCommands(runId, snapshot) ?? []
  const [picked, setPicked] = useState<string[]>([])
  const at = Date.parse(createdAt ?? "")
  const [previous, setPrevious] = useState(() => priorChecks(scope && selectionScope(scope), runId, at))
  useEffect(() => {
    if (previous || !scope || !Number.isFinite(at)) return
    const request = new AbortController()
    void restoreChecks(scope, runId, at, request.signal).catch(() => null).then(ref => {
      if (ref && !request.signal.aborted) setPrevious(ref)
    })
    return () => request.abort()
  }, [scope,runId,at,previous])
  const earlier = useCodevalancheAgentRunSteps(previous?.runId ?? null)
  const before = earlier.nativeSettlement ?? earlier.snapshot
  const original = previous ? reviewCommands(previous.runId, before)?.filter(row => previous.steps.includes(row.step.id)) : null
  useEffect(() => {
    if (previous) void loadCodevalancheAgentRunSteps(previous.runId, { runOver: true })
  }, [previous])
  const selected = rows.filter(row => picked.includes(row.step.id))
  function repair() {
    if (placed.current || !selected.length || !scope) return
    const list = selected.map(row => "#" + (row.position + 1) + " " + row.runner).join(", ")
    if (!prepare(t("studio.workReview.repairPrompt", { list }))) return setCannotWrite(true)
    placed.current = true
    // Rerunning an apparently successful command after an edit should still
    // compare with the original failing test, not the intervening exit code.
    const matches = original?.filter(old => selected.some(row => row.step.label === old.step.label))
    const ref = previous && matches?.length === selected.length && selected.every(row => row.outcome === "done")
      ? { ...previous, steps: matches.map(row => row.step.id) }
      : { runId, at, steps: selected.map(row => row.step.id) }
    rememberChecks(selectionScope(scope), ref)
    saveChecks(scope, ref)
    close()
  }
  function request(platform: string) {
    if (placed.current) return
    if (!prepare(t("studio.workReview.prompt", { platform }))) return setCannotWrite(true)
    placed.current = true
    close()
  }
  return <Dialog open onOpenChange={value => { if (!value) close() }}>
    <DialogContent closeLabel={t("studio.core.close")} className="max-h-[85dvh] overflow-y-auto sm:max-w-lg" data-testid="work-review">
      <DialogHeader>
        <DialogTitle>{t("studio.workReview.title")}</DialogTitle>
        <DialogDescription>{t("studio.workReview.scope")}</DialogDescription>
      </DialogHeader>
      {paths.length > 0 ? <section>
        <h3 className="font-medium">{t("studio.remaining.changedFiles.count", { count: paths.length })}</h3>
        <ul className="mt-1 max-h-32 overflow-y-auto text-platform-caption text-[var(--cv-fg-muted)]">
          {paths.map((path,i) => <li key={i} className="break-all" dir="auto">{path}</li>)}
        </ul>
      </section> : null}
      <section aria-live="polite">
        {scope && (previous || inspectTests) ? <WorkComparison scope={scope} previous={previous} before={before}
          runId={runId} now={snapshot} /> : scope && paths.length ? (
          <Button type="button" className="mb-2" size="sm" variant="outline" data-testid="work-test-changes"
            onClick={() => setInspectTests(true)}>{t("studio.workProof.changes")}</Button>
        ) : null}
        <h3 className="font-medium">{t("studio.workReview.commands")}</h3>
        {!result ? view.loadState === "loading" ? <p>{t("studio.core.loading")}</p> : <>
          <p>{t("studio.workReview.incomplete")}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => void loadCodevalancheAgentRunSteps(runId, { force: true })}>{t("studio.core.retry")}</Button>
        </> : <>
          {result.incomplete ? <p>{t("studio.workReview.incomplete")}</p> : null}
          {result.checks.length ? <ul className="max-h-44 overflow-y-auto">
            {result.checks.map(({ runner, outcome }, index) => <li key={index} className="flex items-center justify-between gap-2 border-b border-[var(--cv-border-subtle)] py-2">
              <label className="flex items-center gap-2">
                {scope && Number.isFinite(at) && (outcome !== "done" || original?.some(old => old.step.label === rows[index].step.label)) ? <Checkbox checked={picked.includes(rows[index].step.id)}
                  onChange={event => {
                    const id = rows[index].step.id
                    setPicked(event.target.checked ? [...picked, id] : picked.filter(old => old !== id))
                  }} /> : null}
                <code dir="ltr">#{rows[index].position + 1} {runner}</code>
              </label>
              <span className={outcome === "failed" ? "text-[var(--cv-danger)]" : "text-[var(--cv-fg-muted)]"}>
                {verdict(outcome)}
              </span>
            </li>)}
          </ul> : <p className="text-[var(--cv-fg-muted)]">{t("studio.workReview.none")}</p>}
        </>}
        {selected.length ? <Button type="button" className="mt-2" size="sm" onClick={repair} data-testid="repair-selected">
          {t("studio.workReview.repair")}
        </Button> : null}
      </section>
      <section>
        <h3 className="font-medium">{t("studio.workReview.draft")}</h3>
        <div className="mt-2 flex flex-wrap gap-2">
          {["Windows","Linux","Windows + Linux"].map(platform =>
            <Button type="button" key={platform} variant="outline" size="sm" onClick={() => request(platform)}>{platform}</Button>)}
        </div>
        {cannotWrite ? <p role="alert">{t("studio.workReview.unavailable")}</p> : null}
      </section>
    </DialogContent>
  </Dialog>
}
