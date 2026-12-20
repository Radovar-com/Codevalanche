"use client"

import { Fragment, useEffect, useMemo, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { fetchCodevalancheStudioProjectsView, requestCodevalancheStudioProjectsAction } from "./codevalancheStudioProjectsSettingsModel"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext"
import { studioRunDecisionRef } from "./codevalancheStudioRequestAnchor"
import { buildCodevalancheStudioCoordinatorAwayLine, type AwayLine, type AwayTarget, type AwayVisit } from "./codevalancheStudioCoordinatorAwayModel"
import { codevalancheStudioWindowId } from "./codevalancheStudioWindowIdentity"

type VisitRead = { visit?: AwayVisit | null; ownerDecisions?: { items: Parameters<typeof buildCodevalancheStudioCoordinatorAwayLine>[0]["decisions"] }
  missionResult?: { workers: NonNullable<Parameters<typeof buildCodevalancheStudioCoordinatorAwayLine>[0]["workers"]> } | null
  /** Who was already stopped when this window's mark was set (kept on this device, per window); null before the first mark. */
  stoppedBefore?: string[] | null
  /** The window whose mark this read is (execuție 36): every read, save and local note uses this window's own identity. */
  windowId?: string }

const stoppedKey = (workspaceId: string, conversationId: string, windowId: string) =>
  `codevalanche.coordinator.visitStopped:${JSON.stringify([workspaceId, conversationId, windowId])}`
/** Kept on this device; `false` when storage refuses it (private mode): the next visit then reports every stop. */
function writeStoppedAtMark(key: string, agentIds: string[]): boolean {
  try { localStorage.setItem(key, JSON.stringify(agentIds)); return true } catch { return false }
}
function readStoppedAtMark(key: string): string[] | null {
  try { const value: unknown = JSON.parse(localStorage.getItem(key) ?? "null"); return Array.isArray(value) ? value.filter(item => typeof item === "string") : null } catch { return null }
}

/**
 * §5b.7: what changed since THIS window's last visit, read once on arrival and again on return to the window;
 * the mark is set on leaving (before the existing "read" moves on). Leaving is the window hidden, the window
 * losing focus to another window, or the conversation closed; returning is the reverse. The window's identity is
 * its own (codevalancheStudioWindowIdentity): two windows on one mission keep two marks, so what one saw stays
 * news in the other (execuție 36, COR-K). An engine without visits answers nothing: no line.
 */
function useCodevalancheStudioCoordinatorVisit(workspaceId: string | null, conversationId: string | null) {
  const [read, setRead] = useState<VisitRead | null>(null)
  const latest = useRef<VisitRead | null>(null)
  useEffect(() => {
    if (!workspaceId || !conversationId) return
    let alive = true
    let windowId: string | null = null
    let away = false
    const controller = new AbortController()
    const load = () => {
      if (!windowId) return
      const id = windowId
      const key = stoppedKey(workspaceId, conversationId, id)
      void fetchCodevalancheStudioProjectsView<VisitRead>(workspaceId, "overview", { visitWindowId: id }, controller.signal)
        .then(view => { latest.current = view; if (alive) setRead({ ...view, stoppedBefore: readStoppedAtMark(key), windowId: id }) }, () => {})
    }
    const mark = () => {
      if (!windowId) return
      // The workers stopped at the mark are not news next time; one stopped after it is ("Export stopped").
      const workers = latest.current?.missionResult?.workers
      if (workers) writeStoppedAtMark(stoppedKey(workspaceId, conversationId, windowId), workers.filter(worker => worker.status === "stopped").map(worker => worker.agentId))
      void requestCodevalancheStudioProjectsAction(workspaceId, { action: "visit_mark", conversationId, windowId }).catch(() => {})
    }
    const leave = () => { if (away) return; away = true; mark() }
    const back = () => { if (!away) return; away = false; load() }
    const onVisibility = () => { if (document.visibilityState === "hidden") leave(); else back() }
    void codevalancheStudioWindowId().then(id => { if (!alive) return; windowId = id; load() })
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("blur", leave)
    window.addEventListener("focus", back)
    return () => {
      alive = false; controller.abort()
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("blur", leave); window.removeEventListener("focus", back)
      if (!away) mark()
      setRead(null)
    }
  }, [workspaceId, conversationId])
  return read
}

const TEXT_KEY = {
  failed: "studio.coordinator.awayLine.failed", agentStopped: "studio.coordinator.awayLine.agentStopped",
  waitsApproval: "studio.coordinator.awayLine.waitsApproval", waitsAnswer: "studio.coordinator.awayLine.waitsAnswer", coordinatorAsks: "studio.coordinator.awayLine.coordinatorAsks",
  blocked: "studio.coordinator.awayLine.blocked", verified: "studio.coordinator.awayLine.verified", previousVerified: "studio.coordinator.awayLine.previousVerified",
  approved: "studio.coordinator.awayLine.approved", denied: "studio.coordinator.awayLine.denied", answered: "studio.coordinator.awayLine.answered", stopped: "studio.coordinator.awayLine.stopped",
} as const

/** Presentation: one line, each part a link to its decision or proof. */
function CodevalancheStudioCoordinatorAwayLineView({ line: { parts, more }, onOpen, windowId }: { line: AwayLine; onOpen(target: AwayTarget): void; windowId?: string }) {
  const { t } = useCodevalancheStudioLocalization()
  if (!parts.length) return null
  return <p role="status" data-testid="coordinator-away-line" data-window-id={windowId} aria-label={t("studio.coordinator.awayLine.label")}
    className="flex min-w-0 flex-wrap items-center gap-x-1 border-b border-[var(--cv-border-subtle)] px-4 py-1.5 text-platform-caption text-[var(--cv-fg-secondary)]">
    {parts.map((part, index) => <Fragment key={part.identity}>
      {index ? <span aria-hidden className="text-[var(--cv-fg-muted)]">·</span> : null}
      <Button type="button" variant="link" size="unstyled" data-testid="coordinator-away-part" data-kind={part.target.kind} data-text={part.text}
        data-identity={part.identity} data-agent-id={part.target.kind === "decision" ? undefined : part.target.agentId}
        data-decision-id={part.target.kind === "decision" ? part.target.decisionId : undefined}
        data-check-id={part.target.kind === "proof" ? part.target.checkId ?? undefined : undefined}
        data-fingerprint={part.target.kind === "proof" ? part.target.fingerprint ?? undefined : undefined}
        className="h-auto min-w-0 whitespace-normal p-0 text-start text-platform-caption" onClick={() => onOpen(part.target)}>
        {t(TEXT_KEY[part.text], { agent: part.who || t("studio.coordinator.title") })}
      </Button>
    </Fragment>)}
    {more ? <span aria-hidden className="text-[var(--cv-fg-muted)]">·</span> : null}
    {more ? <span data-testid="coordinator-away-more" className="text-[var(--cv-fg-muted)]">{t("studio.coordinator.awayLine.more", { count: more })}</span> : null}
  </p>
}

/** The line at the top of the Coordinator's chat, on return to the same mission. */
export function CodevalancheStudioCoordinatorAwayLine() {
  const surface = useCodevalancheStudioCoordinator()
  // Only an engine that keeps decisions with their own identity keeps visits (contract v2): an older one is not asked.
  const engineKeepsVisits = !!surface?.overview && "ownerDecisions" in surface.overview
  const read = useCodevalancheStudioCoordinatorVisit(engineKeepsVisits ? surface.workspaceId : null, engineKeepsVisits ? surface.conversationId : null)
  const line = useMemo(() => buildCodevalancheStudioCoordinatorAwayLine({ visit: read?.visit, decisions: read?.ownerDecisions?.items ?? null,
    workers: read?.missionResult?.workers ?? null, stoppedBefore: read?.stoppedBefore ?? null }), [read])
  if (!surface) return null
  return <CodevalancheStudioCoordinatorAwayLineView line={line} windowId={read?.windowId} onOpen={target => {
    // A verified part opens its agent's conversation: the chat has no result box to open a proof in (Maintainer, 8 Dec 2026).
    if (!target.conversationId) return
    const anchor = target.kind === "decision" && target.requestRef && (target.decisionKind === "worker_approval" || target.decisionKind === "worker_question")
      ? studioRunDecisionRef(target.decisionKind === "worker_question" ? "question" : "approval", target.requestRef) : undefined
    surface.openThread(target.conversationId, anchor)
  }} />
}
