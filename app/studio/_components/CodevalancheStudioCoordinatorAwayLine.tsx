"use client"

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { fetchCodevalancheStudioProjectsView, requestCodevalancheStudioProjectsAction } from "./codevalancheStudioProjectsSettingsModel"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext"
import { formatCodevalancheAbsoluteTime, formatCodevalancheDateTime } from "@/lib/localization/codevalancheTimeFormat"
import { getCodevalancheTimePresentation } from "@/lib/localization/codevalancheLocalePresentationRef"
import { studioCoordinatorDecisionRef } from "./codevalancheStudioCoordinatorDecisionOpen.ts"
import { ownerDecisionNeed } from "./codevalancheStudioDecisionsModel.ts"
import { studioRunDecisionRef, studioRunRef, studioTaskDecisionRef } from "./codevalancheStudioRequestAnchor"
import { buildCodevalancheStudioCoordinatorAwayLine, codevalancheStudioAwayNewsRevision, codevalancheStudioAwayRevision, isCodevalancheStudioAwayLineWrong, readCodevalancheStudioAwayParts,
  type AwayLine, type AwayPart, type AwayTarget, type AwayVisit } from "./codevalancheStudioCoordinatorAwayModel"

type VisitRead = { visit?: AwayVisit | null; ownerDecisions?: { items: Parameters<typeof buildCodevalancheStudioCoordinatorAwayLine>[0]["decisions"] }
  missionResult?: { workers: NonNullable<Parameters<typeof buildCodevalancheStudioCoordinatorAwayLine>[0]["workers"]> } | null }
/** The summary, with the overview the screen had when it was asked for: a different one since then may be newer. */
type VisitShown = { view: VisitRead; overview: unknown }

/**
 * F05: what changed since the owner last read this project's summary, read on arrival, on return to the window and on
 * "Update available". Nothing here marks anything as read by itself: opening a change reads that change, "Mark all as
 * read" the ones on the screen, each in the state shown. An engine without visits answers nothing: no line.
 */
function useCodevalancheStudioCoordinatorVisit(workspaceId: string | null, conversationId: string | null, overview: unknown) {
  const [read, setRead] = useState<VisitShown | null>(null)
  const [round, setRound] = useState(0)
  const load = useCallback(() => setRound(current => current + 1), [])
  const current = useRef(overview); current.current = overview
  useEffect(() => { setRead(null) }, [workspaceId, conversationId])
  useEffect(() => {
    if (!workspaceId || !conversationId) return
    const controller = new AbortController(), asked = current.current
    // A read that fails, or whose changes the engine could not work out, keeps the summary already on the screen.
    void fetchCodevalancheStudioProjectsView<VisitRead>(workspaceId, "overview", { visit: "1" }, controller.signal)
      .then(view => { if (!controller.signal.aborted) setRead(shown => view.visit || !shown?.view.visit ? { view, overview: asked } : shown) }, () => {})
    return () => controller.abort()
  }, [workspaceId, conversationId, round])
  useEffect(() => {
    if (!workspaceId || !conversationId) return
    let away = false
    const leave = () => { away = true }
    const back = () => { if (!away) return; away = false; load() }
    const onVisibility = () => { if (document.visibilityState === "hidden") leave(); else back() }
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("blur", leave)
    window.addEventListener("focus", back)
    return () => {
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("blur", leave); window.removeEventListener("focus", back)
    }
  }, [workspaceId, conversationId, load])
  const markRead = useCallback(async (parts: readonly AwayPart[]) => {
    const seen = readCodevalancheStudioAwayParts(parts)
    if (!workspaceId || !conversationId || !Object.keys(seen).length) return
    // Read again either way: what could not be marked shows again.
    await requestCodevalancheStudioProjectsAction(workspaceId, { action: "visit_read", conversationId, seen }, { background: true }).then(load, load)
  }, [workspaceId, conversationId, load])
  return { read, load, markRead }
}

const TEXT_KEY = {
  failed: "studio.coordinator.awayLine.failed", agentStopped: "studio.coordinator.awayLine.agentStopped",
  recovered: "studio.coordinator.awayLine.recovered", working: "studio.coordinator.awayLine.working", reported: "studio.coordinator.awayLine.reported",
  finished: "studio.coordinator.awayLine.finished", stopUnconfirmed: "studio.coordinator.awayLine.stopUnconfirmed",
  startedAgain: "studio.coordinator.awayLine.startedAgain", notStartedAgain: "studio.coordinator.awayLine.notStartedAgain", stepUnconfirmed: "studio.coordinator.awayLine.stepUnconfirmed",
  waitsApproval: "studio.coordinator.awayLine.waitsApproval", waitsAnswer: "studio.coordinator.awayLine.waitsAnswer", coordinatorAsks: "studio.coordinator.awayLine.coordinatorAsks",
  blocked: "studio.coordinator.awayLine.blocked", verified: "studio.coordinator.awayLine.verified", previousVerified: "studio.coordinator.awayLine.previousVerified",
  approved: "studio.coordinator.awayLine.approved", denied: "studio.coordinator.awayLine.denied", answered: "studio.coordinator.awayLine.answered", stopped: "studio.coordinator.awayLine.stopped",
  replaced: "studio.coordinator.awayLine.replaced", expired: "studio.coordinator.awayLine.expired", withdrawn: "studio.coordinator.awayLine.withdrawn",
} as const

/** Presentation: one line, each part a link to its decision or proof; "+2 more" lists exactly the other two. */
function CodevalancheStudioCoordinatorAwayLineView({ line: { parts, rest }, sinceMs, stale, onOpen, onRead, onUpdate }: { line: AwayLine; sinceMs: number | null; stale: boolean
  onOpen(part: AwayPart): void; onRead(): void; onUpdate(): void }) {
  const { t } = useCodevalancheStudioLocalization()
  const picked = useRef<AwayPart | null>(null)
  if (!parts.length) return null
  const presentation = getCodevalancheTimePresentation()
  // F05-16: the line is of the whole project, so what belongs to another request than the one at work says which.
  const requestOf = ({ request }: AwayPart) => !request || request.current ? null : request.atMs === null ? t("studio.coordinator.awayLine.otherRequestUndated")
    : t("studio.coordinator.awayLine.otherRequest", { time: formatCodevalancheDateTime(request.atMs, presentation, { year: false }) })
  const say = (part: AwayPart) => {
    const words = t(TEXT_KEY[part.text], { agent: part.who || t("studio.coordinator.title") }), request = requestOf(part)
    return request ? <span>{words} <span data-testid="coordinator-away-request" className="text-[var(--cv-fg-muted)]">({request})</span></span> : words
  }
  const facts = (part: AwayPart) => ({ "data-kind": part.target.kind, "data-text": part.text, "data-identity": part.identity,
    title: part.request?.current ? t("studio.coordinator.team.scopeRequest") : part.request?.atMs ? formatCodevalancheAbsoluteTime(part.request.atMs, presentation) : undefined,
    "data-agent-id": part.target.kind === "decision" ? undefined : part.target.agentId,
    "data-decision-id": part.target.kind === "decision" ? part.target.decisionId : undefined,
    "data-check-id": part.target.kind === "proof" ? part.target.checkId ?? undefined : undefined,
    "data-fingerprint": part.target.kind === "proof" ? part.target.fingerprint ?? undefined : undefined })
  // The shared button neither shrinks nor wraps: a long title would run over the close button (N37).
  const link = "h-auto min-w-0 max-w-full shrink whitespace-normal [overflow-wrap:anywhere] p-0 text-start text-platform-caption"
  return <div className="flex min-w-0 items-center gap-2 border-b border-[var(--cv-border-subtle)] px-4 py-1.5 text-platform-caption text-[var(--cv-fg-secondary)]">
    <div role="status" data-testid="coordinator-away-line" aria-label={t("studio.coordinator.awayLine.label")} className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1">
      {parts.map((part, index) => <Fragment key={part.identity}>
        {index ? <span aria-hidden className="text-[var(--cv-fg-muted)]">·</span> : null}
        <Button type="button" variant="link" size="unstyled" data-testid="coordinator-away-part" {...facts(part)} className={link} onClick={() => onOpen(part)}>{say(part)}</Button>
      </Fragment>)}
      {rest.length ? <><span aria-hidden className="text-[var(--cv-fg-muted)]">·</span>
        <DropdownMenu><DropdownMenuTrigger asChild>
          <Button type="button" variant="link" size="unstyled" data-testid="coordinator-away-more" className={link}>{t("studio.coordinator.awayLine.more", { count: rest.length })}</Button>
        </DropdownMenuTrigger>
        {/* What was picked opens once the menu is closed and keeps the focus: the menu would take it back to its button. */}
        <DropdownMenuContent align="start" onCloseAutoFocus={event => { const part = picked.current; picked.current = null; if (part) { event.preventDefault(); onOpen(part) } }}>
          {rest.map(part => <DropdownMenuItem key={part.identity} data-testid="coordinator-away-rest" {...facts(part)} onSelect={() => { picked.current = part }}>{say(part)}</DropdownMenuItem>)}
        </DropdownMenuContent></DropdownMenu></> : null}
      {sinceMs !== null ? <time data-testid="coordinator-away-since" dateTime={new Date(sinceMs).toISOString()} title={formatCodevalancheAbsoluteTime(sinceMs, presentation)}
        className="ms-1 text-[var(--cv-fg-muted)]">{t("studio.coordinator.awayLine.since", { time: formatCodevalancheDateTime(sinceMs, presentation, { year: false }) })}</time> : null}
      {stale ? <><span aria-hidden className="text-[var(--cv-fg-muted)]">·</span>
        <Button type="button" variant="link" size="unstyled" data-testid="coordinator-away-update" className={link} onClick={onUpdate}>{t("studio.coordinator.awayLine.updateAvailable")}</Button></> : null}
    </div>
    <Button type="button" variant="ghost" size="icon-xs" data-testid="coordinator-away-read" aria-label={t("studio.globalHeader.markAllRead")} title={t("studio.globalHeader.markAllRead")} onClick={onRead}>
      <X aria-hidden className="size-[var(--cv-icon-sm)]" /></Button>
  </div>
}

/** The line at the top of the Coordinator's chat, on return to the same mission. */
export function CodevalancheStudioCoordinatorAwayLine() {
  const surface = useCodevalancheStudioCoordinator()
  // Only an engine that keeps decisions with their own identity keeps visits (contract v2): an older one is not asked.
  const engineKeepsVisits = !!surface?.overview && "ownerDecisions" in surface.overview
  const overview = surface?.overview ?? null
  const { read: shown, load, markRead } = useCodevalancheStudioCoordinatorVisit(engineKeepsVisits ? surface.workspaceId : null, engineKeepsVisits ? surface.conversationId : null, overview)
  const read = shown?.view ?? null
  const line = useMemo(() => buildCodevalancheStudioCoordinatorAwayLine({ visit: read?.visit, decisions: read?.ownerDecisions?.items ?? null,
    workers: read?.missionResult?.workers ?? null }), [read])
  // The overview moves on while the summary stays as it was read. Only one that arrived after it was asked for is newer.
  const stale = !!shown && overview !== shown.overview && codevalancheStudioAwayRevision(overview) !== codevalancheStudioAwayRevision(read)
  // With nothing on the screen there is no line to offer the update on: it is read, once for each new state.
  // So is a line that says "to check" of work the panel shows verified, or over.
  const wrong = isCodevalancheStudioAwayLineWrong(line, overview?.tasks)
  const news = stale && (!line.parts.length || wrong) && codevalancheStudioAwayNewsRevision(overview) !== codevalancheStudioAwayNewsRevision(read) ? codevalancheStudioAwayNewsRevision(overview) : null
  const readFor = useRef<string | null>(null)
  useEffect(() => { if (news !== null && readFor.current !== news) { readFor.current = news; load() } }, [news, load])
  if (!surface) return null
  const open = (target: AwayTarget): boolean => {
    if (target.kind === "decision" && !target.closed) {
      const { decisionId, decisionKind, requestRef } = target, id = decisionId.slice(decisionId.indexOf(":") + 1)
      const listed = decisionKind === "coordinator_question" ? `coordinator_question:${requestRef ?? id}` : decisionKind === "check" ? `check:${id}`
        : decisionKind === "routine" ? `routine:${id}` : decisionKind === "action" ? `settle:${id}` : null
      if (listed) return surface.openThread(surface.conversationId, studioCoordinatorDecisionRef(listed)) !== false
    }
    if (!target.conversationId) return false
    return surface.openThread(target.conversationId, placeOf(target)) !== false
  }
  // Where in the agent's thread: its request, the choice it waits for, the attempt that ended, or the one that failed before the repair.
  const placeOf = (target: AwayTarget) => {
    if (target.kind === "proof") return target.failedRunId ? studioRunRef(target.failedRunId) : undefined
    if (target.kind === "agent") {
      const run = surface.overview?.tasks?.find(row => row.assignmentId === target.agentId)?.lastRunId
      return run ? studioRunRef(run) : undefined
    }
    if (target.decisionKind === "merge" || target.decisionKind === "result") {
      const task = surface.overview?.tasks?.find(row => row.assignmentId === target.agentId || row.conversationId === target.conversationId)
      const need = task ? ownerDecisionNeed(task) : null
      return task && need ? studioTaskDecisionRef(task.assignmentId, need) : undefined
    }
    return target.requestRef && (target.decisionKind === "worker_approval" || target.decisionKind === "worker_question")
      ? studioRunDecisionRef(target.decisionKind === "worker_question" ? "question" : "approval", target.requestRef) : undefined
  }
  return <CodevalancheStudioCoordinatorAwayLineView line={line} sinceMs={read?.visit?.since?.atMs ?? null} stale={stale} onUpdate={load} onRead={() => void markRead([...line.parts, ...line.rest])}
    // Read only what did open.
    onOpen={part => { if (open(part.target)) void markRead([part]) }} />
}
