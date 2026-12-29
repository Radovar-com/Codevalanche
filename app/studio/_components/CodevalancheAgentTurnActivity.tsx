"use client"

import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react"
import { isCodevalancheAgentRunStepRealFailure, readCodevalancheAgentRunRecoveredStepIds } from "./codevalancheAgentRunStepExit.ts"
import { classifyCodevalancheAgentRunStep, summarizeCodevalancheAgentRunSteps } from "./codevalancheAgentRunStepsSummary"
import { DisclosureChevron } from "@/components/ui/disclosure-chevron"
import {
  AppWindow,
  Bot,
  Check,
  StatusError,
  FilePen,
  FileText,
  Globe,
  MessageCircleQuestion,
  MousePointerClick,
  ShieldCheck,
  Terminal,
  Wrench,
} from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { useCodevalancheTranscriptDensity } from "@/lib/ui/codevalancheTranscriptDensityPreference"
import { Spinner } from "@/app/_components/Spinner"
import type { CodevalancheAgentRunStep } from "@/lib/agent/codevalancheAgentRunSteps"
import { readCodevalancheRecommendedOption } from "@/lib/agent/codevalancheRecommendedOption"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import {
  claimCodevalancheAgentRunStepsInline,
  loadCodevalancheAgentRunSteps,
  useCodevalancheAgentRunSteps,
} from "./codevalancheAgentRunStepsStore"
import { AgentRunNarrationRow, AgentRunStepRow, AgentRunStepStatus, moveFocusBetweenRows } from "./CodevalancheAgentRunSteps"
import {
  buildCodevalancheAgentTurnActivityTimeline,
  describeCodevalancheAgentTurnActivityGroup,
  foldCodevalancheAgentTurnActivity,
  hasCodevalancheAgentTurnActivity,
  type CodevalancheFinishedPlanStep,
  type CodevalancheFinishedTurn,
  type CodevalancheAgentTurnActivityFamily,
  type CodevalancheAgentTurnActivityItem,
  type CodevalancheAgentTurnActivityTimeline,
} from "./codevalancheAgentTurnActivityModel"
import { readCodevalancheUserQuestionPrompt } from "./codevalancheUserQuestionPrompt"
import { isCodevalancheStepSearchHeldOpen, releaseCodevalancheStepSearchFold, useCodevalancheStepSearchTarget } from "./transcript/codevalancheStepSearchReveal.ts"

/**
 * 13 Oct 2026 (lane A; owner: "we are not like Codex"): what the agent did,
 * WHERE it did it -- quiet rows between the answer's words ("Read
 * src/config.ts ›", "Ran 3 commands ›", the subagent it started, the question
 * it asked and what was answered), each folded until opened. The order and
 * the grouping are `codevalancheAgentTurnActivityModel.ts`'s.
 *
 * A finished turn asks the steps route ONCE, when its message comes near the
 * viewport (the store keeps the answer; a run folded live in this session
 * asks nothing). Until the steps are known -- or when they cannot be placed --
 * the message keeps its old shape: "Worked for …" opening the steps, then the
 * whole answer. A running turn reads its live fold, and the list under the
 * status line stands down for that run while the answer draws its steps.
 */

/** How far below the viewport a finished turn starts asking for its steps. */
const NEAR_VIEWPORT_MARGIN = "800px 0px"

export type CodevalancheAgentTurnActivityState = {
  /** The timeline to draw instead of the plain answer; null keeps the plain answer. */
  timeline: CodevalancheAgentTurnActivityTimeline | null
  /** The run the rows belong to (a Claude Code agent's row opens to its own record through it). */
  runId: string | null
  /** Attach to the message: a finished turn's steps are asked for once it comes near the viewport. */
  observeRef: (node: Element | null) => void
  /** The turn is still working (its rows wait behind the status line). */
  running: boolean
}

export function useCodevalancheAgentTurnActivity(input: {
  /** A finished desktop run's id (the "Worked for" line's run); null otherwise. */
  finishedRunId: string | null
  /** The admitted run attached to this streaming answer. */
  liveRunId: string | null
  body: string
}): CodevalancheAgentTurnActivityState {
  const finishedRunId = input.finishedRunId
  const runId = finishedRunId ?? input.liveRunId
  const view = useCodevalancheAgentRunSteps(runId)
  // Old tool progress can arrive while the history read is in flight. Once
  // the transcript has ended, prefer the journal over an unsettled live fold.
  const snapshot = finishedRunId && !view.snapshot?.settled ? view.nativeSettlement : view.snapshot
  const [near, setNear] = useState(false)
  const observerRef = useRef<IntersectionObserver | null>(null)
  const wantsLoad = Boolean(finishedRunId) && !snapshot && !near
  const observeRef = useCallback((node: Element | null) => {
    observerRef.current?.disconnect()
    observerRef.current = null
    if (!node || !wantsLoad) return
    if (typeof IntersectionObserver === "undefined") {
      setNear(true)
      return
    }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      observer.disconnect()
      setNear(true)
    }, { rootMargin: NEAR_VIEWPORT_MARGIN })
    observer.observe(node)
    observerRef.current = observer
  }, [wantsLoad])
  useEffect(() => () => observerRef.current?.disconnect(), [])
  useEffect(() => {
    if (!finishedRunId || !near) return
    void loadCodevalancheAgentRunSteps(finishedRunId, { runOver: true })
  }, [finishedRunId, near])
  const timeline = useMemo(() => {
    if (!snapshot || (!finishedRunId && snapshot.settled)) return null
    const built = buildCodevalancheAgentTurnActivityTimeline({ snapshot, body: input.body })
    return hasCodevalancheAgentTurnActivity(built) ? built : null
  }, [snapshot, input.body, finishedRunId])
  // Plan in chat 2.2 (Maintainer, 7 Dec 2026): while the turn works its rows wait
  // behind the status line, so the list under it stays; only "Always expand
  // activity", which draws the rows between the words, claims the run.
  const expandAll = useCodevalancheTranscriptDensity() === "expanded"
  const running = !finishedRunId && runId !== null
  const claimsLiveRun = running && timeline !== null && expandAll
  useEffect(() => {
    if (!claimsLiveRun || !runId) return
    return claimCodevalancheAgentRunStepsInline(runId)
  }, [claimsLiveRun, runId])
  return { timeline, runId, observeRef, running }
}

export type CodevalancheAgentTurnActivityText = {
  id: string
  text: string
  /** Where the piece starts in the answer body. */
  start: number
  first: boolean
  last: boolean
  /** The last thing of a running turn: its words are still arriving. */
  tail: boolean
}

export function AgentTurnActivity({
  timeline: wholeTimeline,
  runId,
  running = false,
  finished = null,
  renderText,
}: {
  timeline: CodevalancheAgentTurnActivityTimeline
  runId: string | null
  /** The turn still works: its step rows wait behind the status line (2.2). */
  running?: boolean
  /** The turn ended: its work folds under this line, its final answer stands (2.3). */
  finished?: CodevalancheFinishedTurn | null
  renderText: (piece: CodevalancheAgentTurnActivityText) => ReactNode
}) {
  // §5b.3: the preference sets the initial density. A local toggle changes
  // only this turn. Folded details mount nothing.
  const expandAll = useCodevalancheTranscriptDensity() === "expanded"
  const [flippedIds, setFlippedIds] = useState<ReadonlySet<string>>(() => new Set())
  // COR-S: a search result inside a step holds its group and the step open, over
  // the reader's own folds; leaving the search lets go and the folds are theirs again.
  const search = useCodevalancheStepSearchTarget(runId)
  const searchGroupId = search
    ? wholeTimeline.items.find((item) => item.type === "group" && item.steps.some((step) => step.id === search.stepId))?.id ?? null
    : null
  const heldOpen = useCallback((id: string) => Boolean(search) && (id === searchGroupId || id === search?.stepId)
    && isCodevalancheStepSearchHeldOpen(search, id), [search, searchGroupId])
  const toggle = useCallback((id: string) => {
    // A click on a fold the search holds open hands it back to the reader's own state.
    if (heldOpen(id)) {
      releaseCodevalancheStepSearchFold(id)
      return
    }
    setFlippedIds((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [heldOpen])
  const openIds = useMemo<{ has: (id: string) => boolean }>(() => ({ has: (id) => heldOpen(id) || flippedIds.has(id) !== expandAll }), [flippedIds, expandAll, heldOpen])
  // Plan in chat 2.3 (Maintainer, 7 Dec 2026): a finished turn's work folds under
  // one line; opened, the whole turn reads in order. "Always expand activity"
  // opens it (2.10); a search inside it opens it too.
  const finishedFold = useMemo(() => !running && finished
    ? foldCodevalancheAgentTurnActivity(wholeTimeline, { running: false, hasPlan: finished.steps.length > 0 })
    : null, [wholeTimeline, running, finished])
  const foldLine = finished && finishedFold && (finishedFold.folded.length > 0 || (finished.steps.length > 0 && !finished.planOpen)) ? finished : null
  const routine = useMemo(() => finishedFold?.folded.flatMap((item) => item.type === "group" ? item.steps : []) ?? [], [finishedFold])
  const searchOpensTurn = Boolean(searchGroupId) && isCodevalancheStepSearchHeldOpen(search, TURN_FOLD_ID)
  const lineOpen = Boolean(foldLine) && (openIds.has(TURN_FOLD_ID) || searchOpensTurn)
  const summary = lineOpen || !routine.length ? "" : new Set(routine.map(classifyCodevalancheAgentRunStep)).size > 2
    ? studioT("studio.steps.count", { count: routine.length })
    : summarizeCodevalancheAgentRunSteps(routine)
  const toggleTurn = () => {
    if (searchOpensTurn) releaseCodevalancheStepSearchFold(TURN_FOLD_ID)
    if (!searchOpensTurn || openIds.has(TURN_FOLD_ID)) toggle(TURN_FOLD_ID)
  }
  const timeline = useMemo<CodevalancheAgentTurnActivityTimeline>(() => {
    if (running && !expandAll) return { ...wholeTimeline, items: foldCodevalancheAgentTurnActivity(wholeTimeline, { running: true }).shown }
    if (foldLine && finishedFold && !lineOpen) return { ...wholeTimeline, items: finishedFold.shown }
    return wholeTimeline
  }, [wholeTimeline, running, expandAll, foldLine, finishedFold, lineOpen])
  const texts = timeline.items.filter((item) => item.type === "text")
  const firstTextId = texts[0]?.id ?? null
  const lastTextId = texts[texts.length - 1]?.id ?? null
  const lastItemId = timeline.items[timeline.items.length - 1]?.id ?? null
  // Rows between two pieces of text form one list.
  const blocks: Array<{ key: string; text: Extract<CodevalancheAgentTurnActivityItem, { type: "text" }> | null; rows: CodevalancheAgentTurnActivityItem[] }> = []
  for (const item of timeline.items) {
    if (item.type === "text") {
      blocks.push({ key: item.id, text: item, rows: [] })
      continue
    }
    const current = blocks[blocks.length - 1]
    if (current && current.text === null) current.rows.push(item)
    else blocks.push({ key: `rows:${item.id}`, text: null, rows: [item] })
  }
  return (
    <div className="min-w-0" data-testid="codevalanche-agent-turn-activity">
      {foldLine ? (
        <AgentTurnFoldLine line={summary ? `${foldLine.line} · ${summary}` : foldLine.line} open={lineOpen} onToggle={toggleTurn} />
      ) : finished && finishedFold && (finished.steps.length > 0 || finishedFold.shown.some((item) => item.type === "group")) ? (
        <p className="mb-1 text-platform-caption tabular-nums text-[var(--cv-fg-muted)]">{finished.line}</p>
      ) : null}
      {finished && finishedFold && finished.steps.length > 0 && (lineOpen || finished.planOpen) ? (
        <FinishedPlanSteps steps={finished.steps} />
      ) : null}
      {timeline.omittedStepCount > 0 ? (
        <p className="px-2 pb-1 text-platform-caption text-[var(--cv-fg-muted)]">
          {studioT("studio.steps.omittedSteps", { count: timeline.omittedStepCount })}
        </p>
      ) : null}
      {timeline.omittedNarrationCount > 0 ? (
        <p className="px-2 pb-1 text-platform-caption text-[var(--cv-fg-muted)]">
          {studioT("studio.steps.omittedMessages", { count: timeline.omittedNarrationCount })}
        </p>
      ) : null}
      {blocks.map((block) => block.text ? (
        <Fragment key={block.key}>
          {renderText({
            id: block.text.id,
            text: block.text.text,
            start: block.text.start,
            first: block.text.id === firstTextId,
            last: block.text.id === lastTextId,
            tail: block.text.id === lastItemId,
          })}
        </Fragment>
      ) : (
        <ol
          key={block.key}
          aria-label={studioT("studio.steps.listLabel")}
          data-testid="codevalanche-agent-turn-activity-rows"
          className="-mx-2 my-[var(--cv-chat-gap-block)] min-w-0 first:mt-0 last:mb-0"
          onKeyDown={moveFocusBetweenRows}
        >
          {block.rows.map((item) => item.type === "narration" ? (
            <AgentRunNarrationRow key={item.id} narration={item.narration} />
          ) : item.type === "group" ? (
            item.family === "subagent" || item.liveCommand ? (
              <AgentRunStepRow key={item.id} step={item.steps[0]!} open={openIds.has(item.steps[0]!.id)} onToggle={toggle} runId={runId} liveCommand={item.liveCommand}
                searchQuery={search?.stepId === item.steps[0]!.id ? search.query : null} />
            ) : item.family === "question" ? (
              <AgentTurnQuestionRow key={item.id} step={item.steps[0]!} open={openIds.has(item.id)} onToggle={() => toggle(item.id)} />
            ) : (
              <AgentTurnActivityGroupRow
                key={item.id}
                family={item.family}
                steps={item.steps}
                direct={Boolean(finishedFold) && (!lineOpen || item.steps.length === 1)}
                originalSteps={item.originalSteps}
                open={lineOpen ? heldOpen(item.id) || !flippedIds.has(item.id) : openIds.has(item.id)}
                onToggle={() => toggle(item.id)}
                openStepIds={flippedIds}
                onToggleStep={toggle}
                runId={runId}
                searchStepId={search && item.id === searchGroupId ? search.stepId : null}
                searchStepHeld={Boolean(search && heldOpen(search.stepId))}
                searchQuery={search && item.id === searchGroupId ? search.query : null}
              />
            )
          ) : null)}
        </ol>
      ))}
    </div>
  )
}

/** The fold of a whole finished turn, kept with the reader's other folds. */
const TURN_FOLD_ID = "turn-fold"

function AgentTurnFoldLine({ line, open, onToggle }: { line: string; open: boolean; onToggle: () => void }) {
  return (
    <Button variant="native" size="unstyled"
      type="button"
      data-testid="studio-chat-message-run-duration"
      data-turn-fold=""
      aria-expanded={open}
      onClick={onToggle}
      className={`${ROW_CLASS} -mx-2 mb-1 tabular-nums text-[var(--cv-fg-muted)]`}
    >
      <span className="min-w-0 text-start">{line}</span>
      <span className="shrink-0 text-[var(--cv-fg-secondary)]">{studioT(open ? "studio.planInChat.compact" : "studio.planInChat.detailed")}</span>
      <DisclosureChevron open={open} size="sm" className="text-[var(--cv-fg-muted)]" />
    </Button>
  )
}

/** A finished turn's plan: its ticks, without a frame; the step it stopped or failed on says so. */
function FinishedPlanSteps({ steps }: { steps: readonly CodevalancheFinishedPlanStep[] }) {
  return (
    <ol className="mb-2 space-y-1" data-testid="codevalanche-agent-turn-plan">
      {steps.map((step) => (
        <li key={step.id} className="flex min-w-0 items-start gap-2 text-platform-caption leading-[1.5]" data-plan-step-state={step.state} data-plan-step-mark={step.mark ?? undefined}>
          <span className="flex h-[1lh] shrink-0 items-center">
            {step.mark === "failed" ? (
              <StatusError aria-hidden="true" className="size-[var(--cv-icon)] text-[var(--cv-danger)]" />
            ) : step.state === "done" ? (
              <Check aria-hidden="true" className="size-[var(--cv-icon)] text-[var(--cv-success)]" />
            ) : (
              <span aria-hidden="true" className="size-[var(--cv-icon)] rounded-full border border-[var(--ui-text-placeholder)]" />
            )}
          </span>
          <span className={`min-w-0 ${step.state === "done" ? "text-[var(--codevalanche-neutral-700)]" : "text-[var(--cv-fg-muted)]"}`}>
            {step.title}
            {step.mark ? (
              <span className="text-[var(--cv-fg-muted)]"> · {studioT(step.mark === "failed" ? "studio.planInChat.stepFailed" : "studio.planInChat.stepStopped")}</span>
            ) : null}
          </span>
        </li>
      ))}
    </ol>
  )
}

// 1.1.36, bug 7: the row hugs what it says; the spinner and the chevron follow
// the label with a small gap instead of sitting at the far end of the column.
const ROW_CLASS = "flex w-fit max-w-full min-w-0 items-center gap-2 rounded-[var(--cv-radius-control)] px-2 min-h-[var(--cv-control-sm)] text-left text-platform-caption ui-hover-surface focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--cv-border-strong)]"

const FAMILY_ICONS: Readonly<Record<CodevalancheAgentTurnActivityFamily, typeof Terminal>> = {
  command: Terminal,
  explore: FileText,
  edit: FilePen,
  web: Globe,
  browser: AppWindow,
  computer: MousePointerClick,
  tool: Wrench,
  approval: ShieldCheck,
  subagent: Bot,
  question: MessageCircleQuestion,
}

/** One row for consecutive steps of one family; opened, the steps themselves, each opening to its output. */
function AgentTurnActivityGroupRow({
  family,
  steps,
  originalSteps,
  direct,
  open,
  onToggle,
  openStepIds,
  onToggleStep,
  runId,
  searchStepId = null,
  searchStepHeld = false,
  searchQuery = null,
}: {
  family: CodevalancheAgentTurnActivityFamily
  steps: CodevalancheAgentRunStep[]
  originalSteps?: CodevalancheAgentRunStep[]
  direct: boolean
  open: boolean
  onToggle: () => void
  openStepIds: { has: (id: string) => boolean }
  onToggleStep: (id: string) => void
  runId: string | null
  /** COR-S: the step of this group a search result points at. */
  searchStepId?: string | null
  /** COR-S: the search still holds that step open (the reader has not clicked it). */
  searchStepHeld?: boolean
  /** COR-S: what was searched, marked in that step's output. */
  searchQuery?: string | null
}) {
  const regionId = useId()
  // Compact keeps exceptions as actual rows, even if their siblings were folded.
  // Read retries against the whole group so switching density never changes the verdict.
  const recovered = readCodevalancheAgentRunRecoveredStepIds(originalSteps ?? steps)
  const renderStep = (step: CodevalancheAgentRunStep) => (
    <AgentRunStepRow key={step.id} step={step} open={(searchStepHeld && step.id === searchStepId) || openStepIds.has(step.id) !== (!direct && steps.length === 1)}
      onToggle={onToggleStep} runId={runId} recovered={recovered.has(step.id)} searchQuery={step.id === searchStepId ? searchQuery : null} />
  )
  if (direct) return steps.map(renderStep)
  const Icon = FAMILY_ICONS[family] ?? Wrench
  const label = describeCodevalancheAgentTurnActivityGroup(steps)
  const running = steps.some((step) => step.status === "running")
  // Only real failures are red and counted: a command that exited non-zero answered the agent.
  // A4: a retry that recovered is no alarm either.
  const failed = steps.filter((step) => isCodevalancheAgentRunStepRealFailure(step, recovered.has(step.id))).length
  const lone = steps.length === 1 ? steps[0]! : null
  return (
    <li
      data-testid="codevalanche-agent-turn-activity-group"
      data-group-family={family}
      data-group-status={running ? "running" : failed > 0 ? "failed" : "done"}
      data-group-failed-count={failed}
    >
      <Button variant="native" size="unstyled"
        type="button"
        data-step-row=""
        aria-expanded={open}
        aria-controls={regionId}
        title={label}
        onClick={onToggle}
        className={ROW_CLASS}
      >
        <Icon aria-hidden="true" className="size-[var(--cv-chat-icon-sm)] shrink-0 text-[var(--cv-fg-muted)]" />
        <span className="min-w-0 truncate text-[var(--cv-fg-secondary)]" data-testid="codevalanche-agent-turn-activity-label">{label}</span>
        {lone && lone.status !== "done" ? (
          <AgentRunStepStatus step={lone} />
        ) : !lone && failed > 0 ? (
          <span className={`inline-flex shrink-0 items-center gap-1 text-platform-caption ${open ? "text-[var(--cv-fg-muted)]" : "text-[var(--cv-danger)]"}`} data-testid="codevalanche-agent-turn-activity-failed">
            {/* The open rows mark each failure. Keep the summary count and chevron in place. */}
            {open ? <span aria-hidden="true" className="size-[var(--cv-icon)]" /> : <StatusError aria-hidden="true" className="size-[var(--cv-icon)]" />}
            <span>{studioT("studio.activity.turn.failedCount", { count: failed })}</span>
          </span>
        ) : null}
        {!lone && running ? <Spinner size="sm" aria-hidden className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" /> : null}
        <DisclosureChevron open={open} size="sm" className="text-[var(--cv-fg-muted)]" />
      </Button>
      <div id={regionId} hidden={!open}>
        {open ? (
          <ol className="ml-4 min-w-0 space-y-1 pl-1">
            {steps.map(renderStep)}
          </ol>
        ) : null}
      </div>
    </li>
  )
}

/** The answer as the card showed it: without the "(Recommended)" an agent writes into an option's label. */
const shownAnswer = (answer: readonly string[] | null | undefined) => (answer ?? []).map((words) => readCodevalancheRecommendedOption(words).label).join(", ")

/**
 * A question the agent asked through its question tool (Claude Code's
 * AskUserQuestion, Codex's): what it asked and, under it, what was answered
 * -- "You answered: Postgres" -- or that it was not. Opened, every question
 * with its options, the chosen ones marked.
 */
function AgentTurnQuestionRow({ step, open, onToggle }: { step: CodevalancheAgentRunStep; open: boolean; onToggle: () => void }) {
  const regionId = useId()
  const questions = step.questions ?? []
  const prompt = questions[0]?.prompt || step.label || studioT("studio.steps.kind.question")
  const canOpen = questions.some((question) => question.options.length > 0) || questions.length > 1
  const running = step.status === "running"
  const content = (
    <>
      <MessageCircleQuestion aria-hidden="true" className="size-[var(--cv-chat-icon-sm)] shrink-0 text-[var(--cv-fg-muted)]" />
      <span className="min-w-0 truncate text-[var(--cv-fg-secondary)]" title={prompt} data-testid="codevalanche-agent-run-step-label">{prompt}</span>
      {running || questions.length === 0 ? <AgentRunStepStatus step={step} /> : null}
      {canOpen ? (
        <DisclosureChevron open={open} size="sm" className="text-[var(--cv-fg-muted)]" />
      ) : null}
    </>
  )
  return (
    <li data-testid="codevalanche-agent-run-step" data-step-kind="question" data-step-status={step.status}>
      {canOpen ? (
        <Button variant="native" size="unstyled" type="button" data-step-row="" aria-expanded={open} aria-controls={regionId} onClick={onToggle} className={ROW_CLASS}>
          {content}
        </Button>
      ) : (
        <div className="inline-flex w-fit max-w-full min-w-0 items-center gap-2 px-2 min-h-[var(--cv-control-sm)] text-left text-platform-caption">{content}</div>
      )}
      {!running && questions.length > 0 ? (
        <div className="ml-6 space-y-1 px-2 pb-1" data-testid="codevalanche-agent-turn-question-answers">
          {questions.map((question, index) => (
            <p key={index} className="min-w-0 truncate text-platform-caption text-[var(--cv-fg-muted)]" title={shownAnswer(question.answer) || undefined}>
              {questions.length > 1 ? <span className="text-[var(--cv-fg-secondary)]">{readCodevalancheUserQuestionPrompt({ prompt: question.prompt, promptCode: "unworded" })} · </span> : null}
              <span data-testid="codevalanche-agent-turn-question-answer" data-answered={question.answer && question.answer.length > 0 ? "true" : "false"}>
                {question.answer && question.answer.length > 0
                  ? studioT("studio.activity.turn.answered", { answer: shownAnswer(question.answer) })
                  : studioT("studio.steps.status.unanswered")}
              </span>
            </p>
          ))}
        </div>
      ) : null}
      {canOpen ? (
        <div id={regionId} hidden={!open}>
          {open ? (
            <div className="ml-6 mt-1 mb-1 space-y-2 px-2 py-1" data-testid="codevalanche-agent-turn-question-detail">
              {questions.map((question, index) => (
                <div key={index} className="min-w-0">
                  <p className="whitespace-pre-wrap break-words text-platform-caption text-[var(--cv-fg)]">{readCodevalancheUserQuestionPrompt({ prompt: question.prompt, promptCode: "unworded" })}</p>
                  <ul className="mt-1 space-y-1">
                    {question.options.map((option, optionIndex) => {
                      const chosen = question.answer?.includes(option) ?? false
                      return (
                        <li key={optionIndex} className="flex min-w-0 items-start gap-2 text-platform-caption text-[var(--cv-fg-muted)]" data-chosen={chosen ? "true" : "false"}>
                          {chosen ? <Check aria-hidden="true" className="mt-0 size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-secondary)]" /> : <span aria-hidden="true" className="w-3 shrink-0" />}
                          <span className={`min-w-0 break-words ${chosen ? "text-[var(--cv-fg-secondary)]" : ""}`}>{readCodevalancheRecommendedOption(option).label}</span>
                          {chosen ? <span className="sr-only">{studioT("studio.activity.turn.chosen")}</span> : null}
                        </li>
                      )
                    })}
                    {(question.answer ?? []).filter((answer) => !question.options.includes(answer)).map((answer, answerIndex) => (
                      <li key={`free:${answerIndex}`} className="flex min-w-0 items-start gap-2 text-platform-caption text-[var(--cv-fg-secondary)]" data-chosen="true">
                        <Check aria-hidden="true" className="mt-0 size-[var(--cv-icon)] shrink-0" />
                        <span className="min-w-0 whitespace-pre-wrap break-words">{answer}</span>
                        <span className="sr-only">{studioT("studio.activity.turn.chosen")}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  )
}
