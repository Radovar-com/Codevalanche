"use client"

import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Banner } from "@/components/ui/banner"
import { formatCodevalancheStudioDateTime, translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { readTurnProof, type TurnProof } from "./agentTurnJournalClient"
import { subscribeCodevalancheStudioWorkspaceFilesChanged } from "./codevalancheStudioWorkspaceFilesEvent"
import { checkEvidence } from "./workProof"

export function verdict(value: string) {
  return t(value === "failed" ? "studio.steps.status.failed" : value === "done" ? "studio.workReview.exitOk" : "studio.steps.status.inconclusive")
}

type Inputs = Parameters<typeof checkEvidence>
type Props = { scope: string; previous: Inputs[0] | null; before: Inputs[1]; runId: string; now: Inputs[3] }

function TestChanges({proof}: {proof: TurnProof}) {
  const groups = [
    ["removed","studio.workProof.removed"], ["disabled","studio.workProof.disabled"],
    ["focused","studio.workProof.focused"], ["moved","studio.workProof.moved"],
  ] as const
  return <>{groups.map(([kind,title]) => {
    const items = proof.details?.filter(item => item.kind === kind) ?? []
    const paths = kind === "removed" || kind === "disabled" ? proof[kind] : []
    const located = new Set(items.map(item => item.path))
    if (!items.length && !paths.length) return null
    return <Banner key={kind} tone={kind === "moved" ? "neutral" : "warning"} title={t(title)}>
      <ul className="max-h-32 space-y-1 overflow-y-auto break-all">
        {items.map((item,i) => <li key={i}>
          {item.name ? <bdi className="font-medium">{item.name}</bdi> : null}
          <code dir="ltr" className="block text-platform-caption">
            {item.kind === "moved" ? item.fromPath + ":" + item.fromLine + " → " : null}{item.path}:{item.line}
          </code>
        </li>)}
        {paths.filter(path => !located.has(path)).map(path => <li key={path} dir="auto">{path}</li>)}
      </ul>
    </Banner>
  })}</>
}

// Both checks in a reply and checks opened from a review have the same
// lifetime. A newer read or a closed panel invalidates any late answer.
export function observeProof(workspace: string, read: (signal: AbortSignal) => void) {
  let active: AbortController | undefined
  function check() {
    active?.abort()
    active = new AbortController()
    read(active.signal)
  }
  check()
  const unsubscribe = subscribeCodevalancheStudioWorkspaceFilesChanged(id => { if (!id || id === workspace) check() })
  window.addEventListener("focus",check)
  return () => { active?.abort(); unsubscribe(); window.removeEventListener("focus",check) }
}

export function WorkComparison({scope,previous,before,runId,now}: Props) {
  const [reading, setReading] = useState<{ proof: TurnProof | null; time: string } | null>(null)
  const [revision, refresh] = useState(0)
  useEffect(() => {
    let target: unknown
    try { target = JSON.parse(scope) } catch { target = null }
    if (!Array.isArray(target) || target.length !== 2 || !target.every(value => typeof value === "string" && value)) {
      setReading({proof:null,time:""})
      return
    }
    const [workspace,conversation] = target
    return observeProof(workspace, signal => {
      setReading(null)
      void readTurnProof(workspace,conversation,runId,signal).catch(() => null).then(proof => {
        if (!signal.aborted) setReading({proof,time:formatCodevalancheStudioDateTime(Date.now())})
      })
    })
  }, [scope,runId,revision])
  const proof = reading?.proof ?? null
  const compared = previous ? checkEvidence(previous,before,runId,now,proof) : []
  return <div data-testid="work-comparison" className="mb-3 space-y-2 text-sm">
    <h3 className="font-medium">{t(previous ? "studio.workReview.compare" : "studio.workProof.changes")}</h3>
    {proof ? <TestChanges proof={proof} /> : null}
    {!previous && proof?.current === false ? <Banner tone="warning">{t("studio.workProof.changed")}</Banner> : null}
    {!previous && proof?.current && !proof.omitted && !proof.removed.length && !proof.disabled.length
      && proof.details?.length === 0 ? <p>{t("studio.workProof.none")}</p> : null}
    {compared.map(row => <div key={row.position} data-testid="work-evidence" data-state={reading ? row.state : "loading"}>
      <code dir="ltr">#{row.position + 1} {row.runner}</code> · {verdict(row.before)} → {verdict(row.after)}
      {row.checkedAt !== null ? <time className="block text-platform-caption text-[var(--cv-fg-muted)]"
        dateTime={new Date(row.checkedAt).toISOString()}> · {formatCodevalancheStudioDateTime(row.checkedAt)}</time> : null}
      {row.name ? <p dir="auto" className="break-words font-medium">{row.name}</p> : null}
      {reading ? <Banner className="mt-1" tone={row.state === "changed" ? "warning" : row.state === "passed" ? "success" : "neutral"}>
        {t(row.state === "passed" ? (row.runner === "cargo test" ? "studio.workProof.rustPassed" : "studio.workProof.passed") :
          row.state === "changed" ? "studio.workProof.changed" : "studio.workProof.unconfirmed")}
      </Banner> : null}
    </div>)}
    {previous && compared.length !== previous.steps.length ? <p>{t("studio.workReview.incomplete")}</p> : null}
    {!reading ? <p>{t("studio.core.loading")}</p> : <div className="flex items-center justify-between gap-2 text-platform-caption">
      {proof?.current != null && !proof.omitted && (previous || proof.details)
        ? <span>{t("studio.workProof.checked",{time:reading.time})}</span> : <span>{t("studio.workReview.incomplete")}</span>}
      <Button type="button" variant="outline" size="sm" onClick={() => refresh(n => n+1)}>{t("studio.core.retry")}</Button>
    </div>}
  </div>
}
