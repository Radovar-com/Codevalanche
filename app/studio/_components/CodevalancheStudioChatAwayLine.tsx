"use client"

import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { Check, MessageCircleQuestion, Warning, X } from "@/components/ui/icons"
import { CHAT_CARD_CLASS, CHAT_META_CLASS, CHAT_TITLE_CLASS } from "@/lib/ui/conversation-styles"
import { readCodevalancheUserQuestionPrompt } from "./codevalancheUserQuestionPrompt"
import { Button } from "@/components/ui/button"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { readCodevalancheAgentRunStatusCapabilities } from "@/lib/agent/codevalancheAgentRunStatusTable"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import type { CodevalancheStudioConversationReadModelTurn } from "./containers/codevalancheStudioConversationProjection"
import { collectCodevalancheStudioConversationTouchedFiles } from "./codevalancheStudioConversationTouchedFiles"
import { studioRunDecisionRef } from "./codevalancheStudioRequestAnchor"

type AwayVisitInput = { input: CodevalancheStudioChatPanelProps; turns: readonly CodevalancheStudioConversationReadModelTurn[] }
type Visit = { at: number; answer?: string; request?: string; running?: string | null }
type Arrival = Visit & { left: Visit }
type AwayResult = { selector: string; verdict: string; files?: string; successful: boolean }
type AwayRequest = { selector: string; title: string; detail: string; action: string }
type ScrollRef = CodevalancheStudioChatPanelProps["chatScrollRef"]

// Only identities survive a tab change. A first visit has no known absence.
const departures = new Map<string, Visit>()
function remember(scope: string, visit: Visit) {
  departures.delete(scope)
  departures.set(scope, visit)
  if (departures.size > 128) departures.delete(departures.keys().next().value!)
}

export function CodevalancheStudioChatAwayLine({ input, turns }: AwayVisitInput) {
  const subject = input.composerDraftStorageSubject
  const scope = JSON.stringify([subject?.tenantId, subject?.userId, input.selectedWorkspace?.id, input.selectedWorkspace?.rootDir, input.conversationId])
  return <VisitLine key={scope} scope={scope} input={input} turns={turns}/>
}

function VisitLine({ input, turns, scope }: AwayVisitInput & { scope: string }) {
  const { t } = useCodevalancheStudioLocalization()
  const projection = input.desktopAgentProjection
  const question = projection?.pendingUserQuestion
  const approval = projection?.pendingApproval ?? projection?.pendingRemoteApproval
  const request = question?.status === "waiting" ? studioRunDecisionRef("question", question.requestId)
    : approval ? studioRunDecisionRef("approval", approval.approvalId) : undefined
  // A later run waiting for input may already have its own assistant row.
  const last = turns.findLast(row => row.role === "assistant")
  const turn = request && last?.runId && last.runId === projection?.runId
    ? turns.findLast(row => row.role === "assistant" && row.runId !== last.runId) : last
  const latest = !turn && !turns.length ? input.latestRun : null
  const run = turn?.runId ?? latest?.id
  const message = turn ? turn.steerSegment ? turn.id : turn.serverEntry?.id ?? turn.localEntry?.id ?? turn.id
    : latest ? "latest-run-" + latest.id : undefined
  const history = run ? input.desktopAgentRunHistory?.find(row => row.runId === run) : null
  const workspaceRun = latest ?? (run ? input.agentLoopHistory?.find(row => row.id === run) : null)
  const active = run && projection?.runId === run ? projection : null
  const status = readCodevalancheAgentRunStatusCapabilities(active?.nativeRunStatus ?? active?.status
    ?? history?.nativeRunStatus ?? history?.status ?? workspaceRun?.status)
  const finished = !turn?.liveStatus && !turn?.steerSegment?.runLive && (status ? status.terminal : !!turn?.terminalVerdict)
  const answer = finished ? run || message : undefined
  const running = last?.liveStatus ? last.runId : input.isRunningAgent ? projection?.runId ?? input.admittedDesktopRunId : null
  const current = useRef<Visit>({at:0})
  const [arrival, setArrival] = useState<Arrival | null>(null)
  useLayoutEffect(() => { current.current = { answer, request, running, at: Date.now() } }, [answer, request, running])

  useEffect(() => {
    const scroll = input.chatScrollRef.current
    let blurred = false
    const hidden = () => document.hidden || blurred || !!scroll?.closest('[hidden], [inert], [aria-hidden="true"]')
    let absent = hidden()
    const leave = () => {
      if (absent) return
      absent = true
      remember(scope, { ...current.current, at: Date.now() })
    }
    const back = () => {
      if (hidden()) return
      absent = false
      const left = departures.get(scope)
      if (!left) return
      departures.delete(scope)
      const at = Date.now()
      setArrival(at - left.at >= 60_000 ? { ...current.current, left, at } : null)
    }
    const visibility = () => hidden() ? leave() : back()
    const blur = () => { blurred = true; leave() }
    const focus = () => { blurred = false; back() }
    // A covered project or a closed side chat can remain mounted while working.
    const covers = new MutationObserver(visibility)
    for (let node = scroll?.parentElement; node; node = node.parentElement) {
      covers.observe(node, { attributes: true, attributeFilter: ["hidden", "inert", "aria-hidden"] })
    }
    const typed = (event: Event) => {
      if (event.target === input.chatInputRef.current || event.target === input.chatInputRef.current?.form) setArrival(null)
    }
    visibility()
    document.addEventListener("visibilitychange", visibility)
    document.addEventListener("input", typed, true)
    document.addEventListener("submit", typed, true)
    window.addEventListener("blur", blur)
    window.addEventListener("focus", focus)
    return () => {
      leave()
      document.removeEventListener("visibilitychange", visibility)
      document.removeEventListener("input", typed, true)
      document.removeEventListener("submit", typed, true)
      covers.disconnect()
      window.removeEventListener("blur", blur)
      window.removeEventListener("focus", focus)
    }
  }, [scope, input.chatInputRef, input.chatScrollRef])

  if (!arrival || departures.has(scope)) return null
  const { left } = arrival
  let result: AwayResult | undefined
  let pending: AwayRequest | undefined
  // A run can have started before departure, or be read only after returning.
  const at = Date.parse(active?.finishedAt ?? history?.lastTs ?? workspaceRun?.completedAt ?? turn?.createdAt ?? "")
  if (answer && message && answer !== arrival.running && answer !== left.answer && (arrival.answer === answer && (left.running === answer || at >= left.at)
    || at >= left.at && at <= arrival.at)) {
    const issue = status?.outcome === "failed" || turn?.terminalVerdict === "error" ? t("studio.steps.status.failed")
      : status?.outcome === "stopped" ? t("studio.steps.status.stopped")
      : turn?.terminalVerdict === "blocked" ? t("studio.core.goalStatusBlocked")
      : turn?.terminalVerdict === "warning" || status?.outcome === "interrupted" ? t("studio.steps.warning") : null
    const count = collectCodevalancheStudioConversationTouchedFiles([turn?.serverEntry, workspaceRun]).length || history?.changedPathCount
      || (active?.changeSet?.applyStatus === "applied" ? active.changeSet.changedPathCount : 0)
    result = {
      selector: '[data-message-id="' + CSS.escape(message) + '"]',
      successful: !issue,
      verdict: issue ?? t("studio.steps.status.done"),
      files: count ? t("studio.remaining.changedFiles.count", { count }) : undefined,
    }
  }
  if (request && (request === arrival.request && request !== left.request || result && request === left.request)) {
    const asking = question?.status === "waiting"
    const first = asking ? question.questions?.[0] : null
    pending = {
      selector: '[data-run-decision-ref="' + CSS.escape(request) + '"]',
      title: first ? readCodevalancheUserQuestionPrompt(first) : "",
      detail: t(asking ? "studio.core.runningQuestionPending" : "studio.core.waitingForYourApproval"),
      action: t(asking ? "studio.chat.away.answer" : "studio.runCard.review"),
    }
  }
  if (!result && !pending) return null
  return <Summary key={arrival.at} scrollRef={input.chatScrollRef} elapsed={arrival.at - left.at}
    result={result} pending={pending} dismiss={() => setArrival(null)} />
}

function awayDuration(elapsed: number, locale: string) {
  const seconds = Math.floor(elapsed / 1000)
  const [unit, scale]: [string, number] = seconds >= 86400 ? ["day", 86400] : seconds >= 3600 ? ["hour", 3600]
    : ["minute", 60]
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(Math.floor(seconds / scale))
}

function Summary({ scrollRef, elapsed, result, pending, dismiss }: {
  scrollRef: ScrollRef; elapsed: number; result?: AwayResult; pending?: AwayRequest; dismiss: () => void
}) {
  const { t, translator } = useCodevalancheStudioLocalization()
  const card = useRef<HTMLDivElement>(null)
  const answer = useAwayTarget(scrollRef, result?.selector, card)
  // A question can be docked above the composer. Keep its shortcut beside an unread result.
  const request = useAwayTarget(scrollRef, pending?.selector, card, !!result && answer !== null)
  if (!answer && !request) return null
  const label = t("studio.coordinator.awayLine.label")
  return <div ref={card} role="status" aria-label={label} data-testid="chat-away-line"
    className={`${CHAT_CARD_CLASS} flex shrink-0 flex-col gap-[var(--cv-chat-gap-block)]`}>
    <div className={`${CHAT_META_CLASS} flex items-center justify-between gap-2`}>
      <span>{label}{elapsed >= 1000 ? <> · <bdi>{awayDuration(elapsed, translator.formattingLocale)}</bdi></> : null}</span>
      <Button type="button" variant="ghost" size="icon-xs" aria-label={t("studio.core.dismiss")} onClick={dismiss}>
        <X aria-hidden />
      </Button>
    </div>
    {answer && result ? <Button type="button" variant="native" size="unstyled" onClick={answer.open}
      className="flex min-w-0 items-center gap-2 rounded-cv-control text-start ui-hover-surface">
      <RowText kind={result.successful ? "done" : "issue"} title={answer.excerpt || result.verdict}
        detail={[answer.excerpt && (!result.successful || !result.files) && result.verdict, result.files].filter(Boolean).join(" · ")} />
    </Button> : null}
    {request && pending ? <div className="flex min-w-0 items-center gap-2">
      <RowText kind="request" title={pending.title || pending.detail} detail={pending.title ? pending.detail : ""} />
      <Button type="button" size="sm" onClick={request.open}>{pending.action}</Button>
    </div> : null}
  </div>
}

function RowText({ kind, title, detail }: { kind: "done" | "issue" | "request"; title: string; detail: string }) {
  const Icon = kind === "done" ? Check : kind === "request" ? MessageCircleQuestion : Warning
  const tone = kind === "done" ? "bg-[var(--cv-success-subtle)] text-[var(--cv-success)]"
    : kind === "request" ? "bg-[var(--cv-accent-subtle)] text-[var(--cv-accent)]"
    : "bg-[var(--cv-warning-subtle)] text-[var(--cv-warning)]"
  return <>
    <span aria-hidden className={`flex size-[var(--cv-control-md)] shrink-0 items-center justify-center rounded-full ${tone}`}>
      <Icon className="size-[var(--cv-chat-icon)]" />
    </span>
    <span className="min-w-0 flex-1">
      <bdi className={`block truncate ${CHAT_TITLE_CLASS}`}>{title}</bdi>
      {detail ? <span className={`block truncate ${CHAT_META_CLASS}`}>{detail}</span> : null}
    </span>
  </>
}

function useAwayTarget(scrollRef: ScrollRef, selector: string | undefined, card: ScrollRef, includeVisible = false) {
  const [seen, setSeen] = useState<string>()
  const [target, setTarget] = useState<{ selector: string; element: HTMLElement; excerpt: string }>()
  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (!selector || !scroll || selector === seen) return
    const pane = scroll.closest("[data-codevalanche-chat-workspace]") ?? scroll
    let frame = 0
    let endWasBelow = false
    let located: HTMLElement | undefined
    const measure = () => {
      frame = 0
      const element = pane.querySelector<HTMLElement>(selector)
      if (!element || !element.getClientRects().length) { located = undefined; setTarget(undefined); return }
      const rect = element.getBoundingClientRect()
      const port = (scroll.contains(element) ? scroll : pane).getBoundingClientRect()
      const top = Math.max(0, port.top), bottom = Math.min(innerHeight, port.bottom)
      // Landing at the tail of a long reply does not mean the reader has read through it.
      const reachedEnd = rect.bottom > top && rect.bottom <= bottom + 1
      const atSummary = card.current && scroll.contains(card.current) && card.current.getBoundingClientRect().bottom <= bottom + 1
      const readThrough = endWasBelow && rect.height > bottom - top && !atSummary
      if (!includeVisible && reachedEnd && (rect.top >= top - 1 || readThrough)) {
        setSeen(selector)
        return
      }
      endWasBelow = rect.bottom > bottom + 1
      if (located === element) return
      located = element
      // Only words already rendered to the reader, without raw Markdown or hidden metadata.
      const body = element.querySelector<HTMLElement>(".cv-response-body")
      const excerpt = body?.innerText.trim().split("\n", 1)[0]?.slice(0, 120) ?? ""
      setTarget(old => old?.element === element && old.excerpt === excerpt && old.selector === selector
        ? old : { selector, element, excerpt })
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure) }
    const observer = new MutationObserver(schedule)
    observer.observe(pane, { childList: true, subtree: true })
    pane.addEventListener("scroll", schedule, true)
    window.addEventListener("resize", schedule)
    schedule()
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      pane.removeEventListener("scroll", schedule, true)
      window.removeEventListener("resize", schedule)
    }
  }, [selector, scrollRef, card, seen, includeVisible])
  if (!selector || seen === selector) return null
  if (!target || target.selector !== selector) return undefined
  return { excerpt: target.excerpt, open: () => {
    const row = target.element
    if (!row.isConnected) return
    row.scrollIntoView({ block: "start" })
    row.tabIndex = -1
    row.focus({ preventScroll: true })
    setSeen(selector)
  } }
}
