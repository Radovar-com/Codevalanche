"use client"

import { useId, useMemo, useState, type FormEvent } from "react"
import { StatusStopped, Check, MessageSquare, Square, X } from "@/components/ui/icons"
import { DisclosureChevron } from "@/components/ui/disclosure-chevron"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/app/_components/Spinner"
import { useNowMs } from "@/hooks/useNowMs"
import type { CodevalancheAgentSubagentSummary } from "@/lib/agent/codevalancheAgentSubagentTranscripts"
import {
  readCodevalancheStudioFormattingLocale,
  translateCodevalancheStudio as studioT,
} from "@/lib/localization/codevalancheStudioLocalization"
import { CodevalancheAgentIdenticon } from "./CodevalancheAgentIdenticon"
import type { CodevalancheResponseTimelinePart } from "./codevalancheResponseTimelineModel"
import {
  buildCodevalancheSubagentGroups,
  formatCodevalancheSubagentDuration,
  formatCodevalancheSubagentTokens,
  layoutCodevalancheSubagentSection,
  type CodevalancheSubagentGroups,
  type CodevalancheSubagentView,
} from "./codevalancheSubagentPresentation"
import { useCodevalancheSubagentSummaries } from "./codevalancheSubagentTranscriptStore"
import { Input } from "@/components/ui/input"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheAgentSubagentRequests } from "@/lib/generated/contracts/workspace-routes"

/**
 * The run's agents in the transcript, as ONE quiet line (owner, 11 Oct 2026,
 * "like Claude desktop"): their faces, spaced so each colour reads on its own,
 * what they are doing in the reader's words, and the chevron last. Opened, it
 * is the run's background tasks -- Active, then Ended -- one row per agent with
 * its name, its type, its state, how long it ran and how big it got. The
 * Subagents side panel they used to open is gone (owner, 12 Oct 2026); an agent
 * that is working and whose harness can address it has a Stop and a message.
 *
 * Folded by default; a strip a person opened stays open while the run streams
 * (its state is kept per part, outside the component).
 */

const FACES_SHOWN = 4
const MAX_REMEMBERED_STRIPS = 64
const expandedStrips = new Map<string, boolean>()

function rememberExpanded(partId: string, expanded: boolean) {
  expandedStrips.delete(partId)
  expandedStrips.set(partId, expanded)
  if (expandedStrips.size > MAX_REMEMBERED_STRIPS) expandedStrips.delete(expandedStrips.keys().next().value!)
}

/** "Explore and Plan are working", "5 agents are working", "3 agents finished": the strip's sentence. */
function formatCodevalancheSubagentStripSentence(groups: CodevalancheSubagentGroups, locale: string): string {
  if (groups.activeCount > 0 && groups.activeCount <= 3) {
    const names = groups.active.map((view) => view.label)
    return studioT("studio.core.subagentsNamesWorking", { names: joinNames(names, locale), count: names.length })
  }
  if (groups.activeCount > 3) return studioT("studio.core.subagentsCountWorking", { count: groups.activeCount })
  if (groups.failedCount > 0 || groups.stoppedCount > 0) return studioT("studio.core.subagentsEndedCount", { count: String(groups.doneCount) })
  return studioT("studio.core.subagentsCountEnded", { count: groups.doneCount })
}

function joinNames(names: readonly string[], locale: string): string {
  try {
    return new Intl.ListFormat(locale, { style: "long", type: "conjunction" }).format(names)
  } catch {
    return names.join(", ")
  }
}

export function SubagentGroupRow({
  part,
}: {
  part: Extract<CodevalancheResponseTimelinePart, { kind: "children" }>
}) {
  const [expanded, setExpandedState] = useState(() => expandedStrips.get(part.id) ?? false)
  const regionId = useId()
  const workingChildren = useMemo(() => {
    const latest = new Map(part.activities.map((activity) => [activity.childId, activity]))
    return [...latest.values()].filter((activity) => activity.status === "working").map((activity) => activity.childId)
  }, [part.activities])
  // Sizes are asked for only once the list is open. An already observed verdict
  // also settles the strip, even if its raw activity still says working.
  const summaries = useCodevalancheSubagentSummaries(part.runId ?? null, { load: expanded, workingChildren })
  const hasCurrentWork = workingChildren.some((childId) => (summaries.get(childId)?.status ?? "working") === "working")
  const nowMs = useNowMs(1000, { enabled: expanded && hasCurrentWork })
  const locale = readCodevalancheStudioFormattingLocale()
  const groups = useMemo(() => buildCodevalancheSubagentGroups(part.activities, nowMs, summaries), [part.activities, nowMs, summaries])
  const sentence = formatCodevalancheSubagentStripSentence(groups, locale)
  const toggle = () => {
    rememberExpanded(part.id, !expanded)
    setExpandedState(!expanded)
  }

  return (
    <div className="min-w-0" data-testid="codevalanche-subagent-summary">
      <Button variant="native" size="unstyled"
        type="button"
        data-testid="codevalanche-subagent-tree-toggle"
        aria-expanded={expanded}
        aria-controls={regionId}
        title={sentence}
        onClick={toggle}
        className="inline-flex min-h-[var(--cv-control-sm)] max-w-full items-center gap-2 rounded-md px-1 py-0 text-start text-platform-caption text-[var(--cv-fg-muted)] transition hover:text-[var(--codevalanche-neutral-900)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--codevalanche-brand-primary)]"
      >
        <span className="flex shrink-0 items-center gap-1" data-testid="codevalanche-subagent-faces">
          {groups.ordered.slice(0, FACES_SHOWN).map((view) => (
            <CodevalancheAgentIdenticon key={view.childId} seed={view.childId} size={16} />
          ))}
        </span>
        <span className="min-w-0 truncate" data-testid="codevalanche-subagent-sentence">{sentence}</span>
        {groups.failedCount > 0 ? (
          <X className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-danger)]" aria-label={studioT("studio.runCard.subagentFailed")} />
        ) : null}
        <DisclosureChevron open={expanded} />
      </Button>

      <div id={regionId} hidden={!expanded}>
        {expanded ? (
          <div className="mt-1 space-y-2 ps-1" data-testid="codevalanche-subagent-tree">
            <SubagentTreeSection
              title={groups.activeCount > 0 ? studioT("studio.core.subagentsActiveCount", { count: String(groups.activeCount) }) : null}
              views={groups.active}
              summaries={summaries}
              locale={locale}
              runId={part.runId ?? null}
            />
            <SubagentTreeSection
              title={groups.doneCount > 0 ? studioT("studio.core.subagentsEndedCount", { count: String(groups.doneCount) }) : null}
              views={groups.done}
              summaries={summaries}
              locale={locale}
              runId={null}
            />
          </div>
        ) : null}
      </div>
    </div>
  )
}

function SubagentTreeSection(input: {
  title: string | null
  views: readonly CodevalancheSubagentView[]
  summaries: ReadonlyMap<string, CodevalancheAgentSubagentSummary>
  locale: string
  runId: string | null
}) {
  if (!input.title || input.views.length === 0) return null
  return (
    <section>
      <h3 className="px-2 pb-0 text-platform-caption text-[var(--cv-fg-muted)]">{input.title}</h3>
      <ul className="space-y-1">
        {layoutCodevalancheSubagentSection(input.views).map((row) => (
          <SubagentTreeRow
            key={row.view.childId}
            view={row.view}
            depth={row.depth}
            summary={input.summaries.get(row.view.childId) ?? null}
            locale={input.locale}
            runId={input.runId}
          />
        ))}
      </ul>
    </section>
  )
}

function SubagentTreeRow(input: {
  view: CodevalancheSubagentView
  depth: number
  summary: CodevalancheAgentSubagentSummary | null
  locale: string
  runId: string | null
}) {
  const { view, summary } = input
  const working = view.status === "working"
  const controlRunId = working && view.source === "codex_app_server" ? input.runId : null
  const [composing, setComposing] = useState(false)
  const [failed, setFailed] = useState(false)
  const [sending, setSending] = useState(false)
  async function control(body: { action: "stop" } | { action: "message"; message: string; messageId: string }): Promise<boolean> {
    if (!controlRunId) return false
    setSending(true)
    setFailed(false)
    const request = codevalancheAgentSubagentRequests.POST(controlRunId)
    const ok = await requestCodevalancheRoute(request.path, {
      method: request.method, headers: { "content-type": "application/json" }, body: JSON.stringify({ childId: view.childId, ...body }),
    }).then(response => response.ok, () => false)
    setSending(false)
    setFailed(!ok)
    return ok
  }
  function submitMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const field = event.currentTarget.elements.namedItem("message") as HTMLInputElement
    const message = field.value.trim()
    if (!message) return
    void control({ action: "message", message, messageId: crypto.randomUUID() }).then(ok => { if (ok) setComposing(false) })
  }
  // An agent that ended ran for the harness's own time when it reported one.
  const elapsed = formatCodevalancheSubagentDuration(!working && summary?.durationMs != null ? summary.durationMs : view.elapsedMs)
  const tokenCount = summary ? formatCodevalancheSubagentTokens(summary.tokens, summary.tokensEstimated, input.locale) : null
  const tokens = tokenCount ? studioT("studio.core.subagentTokens", { tokens: tokenCount }) : null
  return (
    <li
      data-testid={`codevalanche-subagent-tree-row-${view.childId}`}
      data-depth={input.depth}
      data-status={view.status}
      style={{ paddingInlineStart: `${input.depth * 14}px` }}
      className="min-w-0"
    >
      <div className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-start text-platform-caption">
        <CodevalancheAgentIdenticon seed={view.childId} size={14} />
        <span className="min-w-0 truncate text-[var(--codevalanche-neutral-700)]" data-testid="codevalanche-subagent-tree-name">{view.label}</span>
        {view.role ? (
          <span className="max-w-[30%] shrink-0 truncate text-platform-caption text-[var(--cv-fg-muted)]" data-testid="codevalanche-subagent-tree-type">{view.role}</span>
        ) : null}
        <span className="ms-auto flex shrink-0 items-center gap-2 text-platform-caption tabular-nums text-[var(--cv-fg-muted)]">
          <SubagentStatusMark status={view.status} />
          {elapsed ? <span data-testid="codevalanche-subagent-tree-time">{elapsed}</span> : null}
          {tokens ? <span data-testid="codevalanche-subagent-tree-tokens">{tokens}</span> : null}
          {controlRunId ? <>
            <Button variant="ghost" size="icon-sm" type="button" data-testid="codevalanche-subagent-message" aria-label={studioT("studio.core.sendMessage")} title={studioT("studio.core.sendMessage")} aria-expanded={composing} onClick={() => setComposing(!composing)}>
              <MessageSquare aria-hidden className="size-[var(--cv-icon)]" />
            </Button>
            <Button variant="ghost" size="icon-sm" type="button" data-testid="codevalanche-subagent-stop" aria-label={studioT("studio.core.runningStop")} title={studioT("studio.core.runningStop")} disabled={sending} onClick={() => void control({ action: "stop" })}>
              <Square aria-hidden className="size-[var(--cv-icon)]" />
            </Button>
          </> : null}
        </span>
      </div>
      {controlRunId && composing ? (
        <form onSubmit={submitMessage} className="ps-6 pb-1">
          <Input variant="bare" name="message" autoFocus disabled={sending} data-testid="codevalanche-subagent-message-input" aria-label={studioT("studio.core.sendMessage")} placeholder={studioT("studio.core.sendMessage")}
            className="w-full rounded-md border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-2 py-1 text-platform-caption text-[var(--cv-fg)] outline-none focus-visible:border-[var(--ui-border-strong)]" />
        </form>
      ) : null}
      {failed ? <p role="status" className="ps-6 text-platform-caption text-[var(--cv-danger)]">{studioT("studio.projects.stalled.title")}</p> : null}
    </li>
  )
}

/** The state, said by our icons; its name is the label a screen reader hears. */
function SubagentStatusMark({ status }: { status: CodevalancheSubagentView["status"] }) {
  if (status === "working") {
    return (
      <>
        <Spinner size="sm" aria-hidden className="size-[var(--cv-icon)] shrink-0" />
        <span className="sr-only">{studioT("studio.core.subagentWorking")}</span>
      </>
    )
  }
  if (status === "failed") return <X className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-danger)]" aria-label={studioT("studio.core.subagentFailed")} />
  // Defect 10: a stopped agent is not a green check.
  if (status === "stopped") return <StatusStopped className="size-[var(--cv-icon)] shrink-0" aria-label={studioT("studio.core.subagentStopped")} />
  return <Check className="size-[var(--cv-icon)] shrink-0" aria-label={studioT("studio.core.subagentFinished")} />
}
