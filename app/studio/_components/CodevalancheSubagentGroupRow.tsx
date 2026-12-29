"use client"

import { useContext, useLayoutEffect, useMemo, useRef } from "react"
import { ChevronRight } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { buildCodevalancheSubagentGroups, type CodevalancheSubagentView } from "./codevalancheSubagentPresentation"
import { useCodevalancheSubagentSummaries } from "./codevalancheSubagentTranscriptStore"
import { SubagentPaneContext, type SubagentPart } from "./SubagentPaneContext"

export function useSubagentGroups(part: SubagentPart, now: number, load: boolean, parentEnded?: boolean) {
  const workingChildren = useMemo(() => {
    const latest = new Map(part.activities.map(activity => [activity.childId, activity]))
    return [...latest.values()].filter(activity => activity.status === "working").map(activity => activity.childId)
  }, [part.activities])
  const summaries = useCodevalancheSubagentSummaries(part.runId ?? null, { load, workingChildren, parentEnded })
  return useMemo(() => buildCodevalancheSubagentGroups(part.activities, now, summaries), [part.activities, now, summaries])
}

export function AgentDot({status}: {status: CodevalancheSubagentView["status"]}) {
  const color = status === "working" ? "bg-[var(--codevalanche-brand-primary)]"
    : status === "failed" ? "bg-[var(--cv-danger)]"
      : status === "finished" ? "bg-[var(--cv-success)]" : "bg-[var(--cv-fg-muted)]"
  return <span aria-hidden className={"size-2 shrink-0 rounded-full " + color} />
}

/** The December decision replaces the October inline tree. The transcript
 * keeps one status row. Only a deliberate click opens the existing side pane. */
export function SubagentGroupRow({part, parentEnded}: {part: SubagentPart; parentEnded?: boolean}) {
  const pane = useContext(SubagentPaneContext)
  const opener = useRef<HTMLButtonElement>(null)
  const rows = pane?.rows
  const groups = useSubagentGroups(part, 0, false, parentEnded)
  useLayoutEffect(() => {
    if (opener.current && rows) return rows.put({part, parentEnded, opener: opener.current})
  }, [rows, part, parentEnded])
  if (!groups.ordered.length) return null
  const status = groups.activeCount ? "working" : groups.failedCount ? "failed" : groups.stoppedCount ? "stopped" : "finished"
  const sentence = status === "working" ? studioT("studio.subagents.working", {count: groups.activeCount})
    : status === "finished" ? studioT("studio.subagents.finished", {count: groups.doneCount})
      : studioT("studio.core.subagentsEndedCount", {count: String(groups.doneCount)})
  return (
    <div className="min-w-0" data-testid="codevalanche-subagent-summary">
      <Button ref={opener} type="button" variant="native" size="unstyled"
        disabled={!pane} aria-expanded={pane?.selected?.part.id === part.id && pane.selected.part.runId === part.runId}
        data-testid="codevalanche-subagent-tree-toggle"
        onClick={event => pane?.open({part, parentEnded, opener: event.currentTarget})}
        className="inline-flex min-h-[var(--cv-control-sm)] max-w-full items-center gap-2 rounded-md px-1 text-start text-platform-caption text-[var(--cv-fg-muted)] hover:text-[var(--cv-fg)]">
        <AgentDot status={status} />
        <span aria-live="polite"><bdi>{sentence}</bdi></span>
        {pane ? <ChevronRight className="size-[var(--cv-icon)] shrink-0 rtl:rotate-180" aria-hidden /> : null}
      </Button>
    </div>
  )
}
