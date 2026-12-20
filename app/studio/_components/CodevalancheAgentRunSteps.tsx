"use client"
import { formatCodevalancheCompactTokens, formatCodevalancheDuration as formatSharedDuration } from "../../../lib/localization/codevalancheDisplayFormat.ts"
import { classifyCodevalancheAgentRunStepOutcome, codexCommandMayStillRun, readCodevalancheAgentRunStepExitCode } from "./codevalancheAgentRunStepExit.ts"
import { DisclosureChevron } from "@/components/ui/disclosure-chevron"

import { Button } from "@/components/ui/button"
import { ToolStatusMark } from "@/components/ui/agent-activity"

import { memo, useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import {
  AppWindow,
  Bot,
  CircleSlash,
  StatusError,
  FilePen,
  FilePlus,
  FileText,
  FileX,
  FoldVertical,
  Globe,
  ListTree,
  MessageCircleQuestion,
  MousePointerClick,
  Search,
  ShieldCheck,
  Terminal,
  Warning,
  Wrench,
} from "@/components/ui/icons"
import { Spinner } from "@/app/_components/Spinner"
import { useNowMs } from "@/hooks/useNowMs"
import type {
  CodevalancheAgentRunNarration,
  CodevalancheAgentRunStep,
  CodevalancheAgentRunStepsSnapshot,
} from "@/lib/agent/codevalancheAgentRunSteps"
import { parseCodevalancheNativeCompactionNote } from "@/lib/agent/codevalancheAgentRunSteps"
import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import { readBrowserVisibilitySource, startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"
import {
  loadCodevalancheAgentRunSteps,
  useCodevalancheAgentRunSteps,
  useCodevalancheAgentRunStepsShownInline,
  type CodevalancheAgentRunStepsView,
} from "./codevalancheAgentRunStepsStore"
import {
  AgentRunStepsToggle,
  readCodevalancheAgentRunStepsExpanded,
  rememberCodevalancheAgentRunStepsExpanded,
  useCodevalancheAgentRunStepsExpanded,
} from "./CodevalancheAgentRunStepsHeader"
import { summarizeCodevalancheAgentRunSteps } from "./codevalancheAgentRunStepsSummary"
import { watchObservedRunningWork } from "./codevalancheObservedRunningWork"
import { useCodevalancheSubagentTranscript } from "./codevalancheSubagentTranscriptStore"
import { runningWorkStreamEnabled } from "./useCodevalancheRunningWork"
import {
  findCodevalancheStepSearchMatch,
  isCodevalancheStepSearchHeldOpen,
  releaseCodevalancheStepSearchFold,
  useCodevalancheStepSearchLanding,
  useCodevalancheStepSearchTarget,
} from "./transcript/codevalancheStepSearchReveal.ts"

/**
 * What the agent did in a turn, one row per step (lane ST, 25 Sep 2026).
 *
 * A finished turn: "Worked for 2m 47s · 14 steps" is a disclosure. Closed, it
 * costs nothing -- no request, no fold. Open, it shows the turn's rows: the
 * ones this session folded while the turn streamed, or, for a turn loaded from
 * history, the rows of ONE request to the steps route.
 *
 * A running turn: under the live status line, "14 steps" opens the same list,
 * updating as steps arrive.
 *
 * A row is the step's kind (an icon, named for screen readers), what it acted
 * on (the command, the project-relative path, the URL), how it ended and how
 * long it took. A row with output opens to its last lines.
 *
 * Lot D — D3: a finished turn's list also carries what the turn SAID between
 * its steps -- the agent's messages and the messages the person steered in --
 * each where it happened (Q77, Q67), and one row per Codex subagent (Q76). The
 * final answer is never repeated here: the answer entry shows it.
 *
 * What the harness's own automatic reviewer said (4 Oct 2026): a step Codex's
 * reviewer did not approve says so under its row, with the reviewer's reason,
 * and a warning the harness reported (`guardianWarning`) is a line of its own
 * where it happened -- in a running turn's list too, since nothing else in the
 * conversation shows it. Both are the harness's words, shown as reported.
 *
 * 11 Oct 2026 (owner, "like Claude desktop"): every group starts folded and its
 * header says what is inside ("Ran 4 commands and read 3 files",
 * `codevalancheAgentRunStepsSummary.ts`); a row reads the harness's own
 * description of the step when it gave one, and the command it ran is one
 * click away, at the top of the row's detail.
 */

type StepKindPresentation = {
  icon: typeof Terminal
  labelKey: CodevalancheStudioLocaleKey
}

const KIND_PRESENTATION: Readonly<Record<CodevalancheAgentRunStep["kind"], StepKindPresentation>> = {
  command: { icon: Terminal, labelKey: "studio.steps.kind.command" },
  file_read: { icon: FileText, labelKey: "studio.steps.kind.fileRead" },
  file_edit: { icon: FilePen, labelKey: "studio.steps.kind.fileEdit" },
  search: { icon: Search, labelKey: "studio.steps.kind.search" },
  web: { icon: Globe, labelKey: "studio.steps.kind.web" },
  browser: { icon: AppWindow, labelKey: "studio.steps.kind.browser" },
  computer_use: { icon: MousePointerClick, labelKey: "studio.steps.kind.computerUse" },
  question: { icon: MessageCircleQuestion, labelKey: "studio.steps.kind.question" },
  approval: { icon: ShieldCheck, labelKey: "studio.steps.kind.approval" },
  tool: { icon: Wrench, labelKey: "studio.steps.kind.tool" },
  // Lot D — D3 (Q76)
  subagent: { icon: Bot, labelKey: "studio.steps.kind.subagent" },
}

function presentKind(step: CodevalancheAgentRunStep): StepKindPresentation {
  if (step.kind === "file_edit") {
    // Astra's Linux audit, 17 Dec 2026: waiting for approval, declined or cut
    // short, the file was not (known to be) changed; the row's status says which.
    if (step.status !== "done") {
      const icon = step.fileAction === "create" ? FilePlus : step.fileAction === "delete" ? FileX : FilePen
      return { icon, labelKey: "studio.steps.kind.fileChange" }
    }
    if (step.fileAction === "create") return { icon: FilePlus, labelKey: "studio.steps.kind.fileCreate" }
    if (step.fileAction === "delete") return { icon: FileX, labelKey: "studio.steps.kind.fileDelete" }
    if (step.fileAction === "write") return { icon: FilePen, labelKey: "studio.steps.kind.fileWrite" }
  }
  return KIND_PRESENTATION[step.kind] ?? KIND_PRESENTATION.tool
}

/** Sub-second steps read "0.4s"; the rest use the transcript's own duration words. */
export function formatCodevalancheAgentRunStepDuration(durationMs: number): string {
  return formatSharedDuration(durationMs)
}

const MIN_SHOWN_STEP_DURATION_MS = 100
// The row hugs what it says (1.1.36, bug 7): status, time and chevron follow the label, as on the rows above it.
const ROW_CLASS = "flex w-fit max-w-full min-w-0 items-center gap-2 rounded-[var(--cv-radius-control)] px-2 min-h-[var(--cv-control-sm)] text-left text-platform-caption leading-[1.5]"

/**
 * The finished turn's "Worked for …" line, as the disclosure of its steps.
 * Nothing is asked for until it is opened.
 */
export function AgentRunStepsDisclosure({
  runId,
  summary,
  runOver = true,
  testId,
  className = "mt-2",
  hideWhenNothingRecorded = false,
}: {
  runId: string
  /** "Worked for 2m 47s" / "Failed after 32s". */
  summary: string
  /** Plan in chat 2.9: once the turn is known to have used no tool, it draws no line at all. */
  hideWhenNothingRecorded?: boolean
  /** The run has ended: a live fold that never saw the end is replaced by the server's rows. */
  runOver?: boolean
  testId?: string
  /** Lot D — D3: the spacing of where the line sits (above the answer it reads "mb-2"). */
  className?: string
}) {
  // 11 Oct 2026: folded unless this run's steps were opened in this session
  // (while it ran, say), so the turn ending does not fold what a person opened.
  const [expandedState, setExpandedState] = useState(() => readCodevalancheAgentRunStepsExpanded(runId))
  const [expanded, setExpanded] = useStepSearchHeldDisclosure(runId, expandedState, (next) => {
    rememberCodevalancheAgentRunStepsExpanded(runId, next)
    setExpandedState(next)
  }, runOver)
  const view = useCodevalancheAgentRunSteps(runId)
  const regionId = useId()
  const observeRef = useAgentRunStepsNearViewportLoad(runId, runOver, view)
  // Q72 (lot D · D2): "Worked for 5s · 0 steps" counted nothing.
  // 9 Nov 2026 (ui-1141): a turn with nothing recorded is plain text -- no
  // chevron, nothing to open. It used to open onto "No steps were recorded
  // for this turn." and a "Try again" that read the same empty answer again.
  // The chevron appears once the harness's rows are known to exist.
  // 11 Oct 2026: once the steps are known, what they did ("Ran 4 commands").
  const steps = view.snapshot?.steps ?? null
  const stepsSummary = steps && steps.length > 0 ? summarizeCodevalancheAgentRunSteps(steps) : ""
  if (!hasCodevalancheAgentRunStepRows(view.snapshot, false)) {
    if (hideWhenNothingRecorded && view.snapshot && !hasCodevalancheAgentRunCompaction(view.snapshot)) return null
    return (
      <div ref={observeRef} className={className} data-testid={testId} data-steps-state={view.snapshot ? "none" : "unknown"}>
        <p className="text-platform-caption leading-[1.5] tabular-nums text-[var(--cv-fg-muted)]">{summary}</p>
        <AgentRunCompactionMarkers snapshot={view.snapshot} />
      </div>
    )
  }
  return (
    <div className={className} data-testid={testId}>
      <AgentRunStepsToggle expanded={expanded} regionId={regionId} onToggle={() => setExpanded(!expanded)}>
        <span>{summary}</span>
        {stepsSummary ? (
          <>
            <span aria-hidden="true">·</span>
            <span className="min-w-0 truncate" title={stepsSummary} data-testid="codevalanche-agent-run-steps-summary">{stepsSummary}</span>
          </>
        ) : null}
      </AgentRunStepsToggle>
      {expanded ? null : <AgentRunCompactionMarkers snapshot={view.snapshot} />}
      <div id={regionId} hidden={!expanded} data-testid="codevalanche-agent-run-steps-region">
        {expanded && view.snapshot ? <AgentRunStepList snapshot={view.snapshot} live={false} /> : null}
      </div>
    </div>
  )
}

/** Whether a turn has anything to open: a step, or (finished) what it said between its steps. */
function hasCodevalancheAgentRunStepRows(snapshot: CodevalancheAgentRunStepsSnapshot | null, live: boolean): boolean {
  if (!snapshot) return false
  // A running turn opens once it has a step (a compaction before it is said under the line).
  if (live) return snapshot.totalStepCount > 0
  return snapshot.steps.length > 0 || (snapshot.narration ?? []).length > 0
}

/** The silent re-reads of a turn's steps after a failed read, then it stays plain text. */
const AGENT_RUN_STEPS_RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000, 30_000]
const NEAR_VIEWPORT_MARGIN = "600px 0px"

/**
 * A finished turn asks for its steps once it comes near the viewport (one
 * request, deduplicated with the inline activity's own), so the line knows
 * whether it has anything to open before anyone clicks. A failed read is
 * retried quietly, a few times; nothing on screen says it failed.
 */
function useAgentRunStepsNearViewportLoad(runId: string, runOver: boolean, view: CodevalancheAgentRunStepsView) {
  const [near, setNear] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const observer = useRef<IntersectionObserver | null>(null)
  const observeRef = useCallback((node: Element | null) => {
    observer.current?.disconnect()
    observer.current = null
    if (!node || near) return
    if (typeof IntersectionObserver === "undefined") {
      setNear(true)
      return
    }
    const watcher = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      watcher.disconnect()
      setNear(true)
    }, { rootMargin: NEAR_VIEWPORT_MARGIN })
    watcher.observe(node)
    observer.current = watcher
  }, [near])
  useEffect(() => () => observer.current?.disconnect(), [])
  useEffect(() => {
    if (!near) return
    void loadCodevalancheAgentRunSteps(runId, { runOver, force: attempt > 0 })
  }, [near, runId, runOver, attempt])
  const failed = near && view.loadState === "error" && !view.snapshot
  useEffect(() => {
    if (!failed || attempt >= AGENT_RUN_STEPS_RETRY_DELAYS_MS.length) return
    const timer = setTimeout(() => setAttempt((value) => value + 1), AGENT_RUN_STEPS_RETRY_DELAYS_MS[attempt])
    return () => clearTimeout(timer)
  }, [failed, attempt])
  return observeRef
}

/**
 * COR-S: a search result inside one of this run's steps holds the run's list
 * open over the reader's own choice (and asks for the rows at once); a click
 * on it while held hands it back, and leaving the search lets go of it.
 */
function useStepSearchHeldDisclosure(runId: string, expanded: boolean, setExpanded: (next: boolean) => void, runOver: boolean): [boolean, (next: boolean) => void] {
  const search = useCodevalancheStepSearchTarget(runId)
  const foldId = `steps:${runId}`
  const held = isCodevalancheStepSearchHeldOpen(search, foldId)
  useEffect(() => {
    if (search) void loadCodevalancheAgentRunSteps(runId, { runOver })
  }, [search, runId, runOver])
  return [held || expanded, (next: boolean) => {
    if (held) {
      releaseCodevalancheStepSearchFold(foldId)
      if (!next && expanded) setExpanded(false)
      return
    }
    setExpanded(next)
  }]
}

/** Show the steps of the exact native run supplied by the transcript. */
export function AgentRunStepsLiveSlot({
  runLive,
  projectionRunId,
  underStatusLine = false,
}: {
  runLive: boolean
  projectionRunId: string | null
  /**
   * Plan in chat 2.2 (Maintainer, 7 Dec 2026): the turn's status line is the
   * header -- a click on it opens the steps here, under it, in order and
   * without a frame; the list draws no header of its own.
   */
  underStatusLine?: boolean
}) {
  if (!runLive || !projectionRunId) return null
  return underStatusLine
    ? <AgentRunStepsUnderStatusLine key={projectionRunId} runId={projectionRunId} />
    : <AgentRunStepsLiveDisclosure key={projectionRunId} runId={projectionRunId} />
}

/** Whether a running turn has steps a click on its status line can open. */
export function useCodevalancheAgentRunHasStepRows(runId: string | null): boolean {
  const view = useCodevalancheAgentRunSteps(runId)
  return hasCodevalancheAgentRunStepRows(view.snapshot, true)
}

function AgentRunStepsUnderStatusLine({ runId }: { runId: string }) {
  const chosen = useCodevalancheAgentRunStepsExpanded(runId)
  const [expanded] = useStepSearchHeldDisclosure(runId, chosen, useCallback((next: boolean) => {
    rememberCodevalancheAgentRunStepsExpanded(runId, next)
  }, [runId]), false)
  const view = useCodevalancheAgentRunSteps(runId)
  const folding = view.source === "live"
  const watch = !folding && !view.snapshot?.settled
  useEffect(() => {
    if (!watch) return
    const read = () => loadCodevalancheAgentRunSteps(runId, { force: true })
    if (runningWorkStreamEnabled) {
      return watchObservedRunningWork(runId, read, { visibility: readBrowserVisibilitySource() })
    }
    return startVisibleCompletionScheduledBrowserPoll(read, WATCHED_RUN_POLL_MS)
  }, [watch, runId])
  if (!view.snapshot || !hasCodevalancheAgentRunStepRows(view.snapshot, true)) {
    return hasCodevalancheAgentRunCompaction(view.snapshot)
      ? <div data-testid="codevalanche-agent-run-steps-live" className="px-1"><AgentRunCompactionMarkers snapshot={view.snapshot} /></div>
      : null
  }
  return (
    <div data-testid="codevalanche-agent-run-steps-live" className="px-1">
      {expanded ? null : <AgentRunCompactionMarkers snapshot={view.snapshot} />}
      <div id={codevalancheAgentRunStepsRegionId(runId)} hidden={!expanded} data-testid="codevalanche-agent-run-steps-region">
        {expanded ? <AgentRunStepList snapshot={view.snapshot} live /> : null}
      </div>
    </div>
  )
}

/** The id the status line's aria-controls names for the steps opened under it. */
export function codevalancheAgentRunStepsRegionId(runId: string): string {
  return `codevalanche-agent-run-steps-${runId.replace(/[^A-Za-z0-9_-]/gu, "-")}`
}

/**
 * A visible, watched turn without a stream uses the Studio's running-work cadence.
 */
const WATCHED_RUN_POLL_MS = 5_000
/**
 * Owner, 11 Oct 2026 ("like Claude desktop"), reversing 9 Oct: a running
 * turn's steps start FOLDED under a header that says what they did, and a
 * group a person opened stays open, per run, while the run streams.
 */
function AgentRunStepsLiveDisclosure({ runId }: { runId: string }) {
  const [expandedState, setExpandedState] = useState(() => readCodevalancheAgentRunStepsExpanded(runId))
  const [expanded, setExpanded] = useStepSearchHeldDisclosure(runId, expandedState, useCallback((next: boolean) => {
    rememberCodevalancheAgentRunStepsExpanded(runId, next)
    setExpandedState(next)
  }, [runId]), false)
  const view = useCodevalancheAgentRunSteps(runId)
  const regionId = useId()
  const folding = view.source === "live"
  // 13 Oct 2026 (lane A): the answer draws these steps between its words.
  const shownInline = useCodevalancheAgentRunStepsShownInline(runId)
  const hasRows = hasCodevalancheAgentRunStepRows(view.snapshot, true)
  const [openIds, toggleStep] = useOpenStepIds()
  // A command can start after any completed step, even with the history folded.
  const watch = !folding && !shownInline && !view.snapshot?.settled
  useEffect(() => {
    if (!watch) return
    const read = () => loadCodevalancheAgentRunSteps(runId, { force: true })
    if (runningWorkStreamEnabled) {
      return watchObservedRunningWork(runId, read, { visibility: readBrowserVisibilitySource() })
    }
    return startVisibleCompletionScheduledBrowserPoll(read, WATCHED_RUN_POLL_MS)
  }, [watch, runId])
  if (shownInline) return null
  // Nothing to open yet: no step recorded (#141: a compaction is still said).
  // 9 Nov 2026: never an empty list behind a chevron, streamed or watched.
  if (!hasRows) {
    return hasCodevalancheAgentRunCompaction(view.snapshot)
      ? <div data-testid="codevalanche-agent-run-steps-live" className="px-1"><AgentRunCompactionMarkers snapshot={view.snapshot} /></div>
      : null
  }
  // Memoized per snapshot: the header re-reads it on each notify tick for free.
  const steps = view.snapshot?.steps ?? null
  const activeCommands = !expanded && !view.snapshot?.settled
    ? steps?.filter(step => step.kind === "command" && step.status === "running")
    : null
  const stepsSummary = steps && steps.length > 0 ? summarizeCodevalancheAgentRunSteps(steps) : ""
  return (
    <div data-testid="codevalanche-agent-run-steps-live" className="px-1">
      <AgentRunStepsToggle expanded={expanded} regionId={regionId} onToggle={() => setExpanded(!expanded)}>
        <ListTree aria-hidden="true" className="size-[var(--cv-chat-icon-sm)] shrink-0" />
        <span className="min-w-0 truncate" title={stepsSummary || undefined} data-testid="codevalanche-agent-run-steps-summary">
          {stepsSummary || studioT("studio.steps.show")}
        </span>
      </AgentRunStepsToggle>
      {activeCommands?.length ? (
        <ol onKeyDown={moveFocusBetweenRows}>
          {activeCommands.map(step => (
            <AgentRunStepRow key={step.id} step={step} liveCommand open={openIds.has(step.id)} onToggle={toggleStep} runId={runId} />
          ))}
        </ol>
      ) : null}
      {expanded ? null : <AgentRunCompactionMarkers snapshot={view.snapshot} />}
      <div id={regionId} hidden={!expanded} data-testid="codevalanche-agent-run-steps-region">
        {expanded && view.snapshot ? <AgentRunStepList snapshot={view.snapshot} live /> : null}
      </div>
    </div>
  )
}

/** What the harness itself reported about the turn, rather than what the agent said. */
function isHarnessNote(item: CodevalancheAgentRunNarration): boolean {
  return item.kind === "warning" || item.kind === "compaction"
}

/**
 * Lot D — D3: a finished turn's rows with what it said between them, in the
 * order it happened. Each narration item names the first step that came after
 * it; one whose step is no longer carried (a long turn's oldest rows leave
 * first) was earlier than every row shown, so it leads.
 */
type CodevalancheAgentRunLogItem =
  | { type: "step"; step: CodevalancheAgentRunStep }
  | { type: "narration"; narration: CodevalancheAgentRunNarration }

function buildCodevalancheAgentRunLog(
  snapshot: Pick<CodevalancheAgentRunStepsSnapshot, "steps" | "narration">,
  includeNarration: boolean,
): CodevalancheAgentRunLogItem[] {
  // A running turn's words are in the answer entry above, so only a finished
  // turn's list carries them; a harness warning or compaction is shown nowhere
  // else, so it is carried either way.
  const narration = (snapshot.narration ?? []).filter((item) => includeNarration || isHarnessNote(item))
  if (narration.length === 0) return snapshot.steps.map((step) => ({ type: "step", step }))
  const stepIds = new Set(snapshot.steps.map((step) => step.id))
  const beforeStep = new Map<string, CodevalancheAgentRunNarration[]>()
  const leading: CodevalancheAgentRunNarration[] = []
  const trailing: CodevalancheAgentRunNarration[] = []
  for (const item of narration) {
    if (item.beforeStepId === null) trailing.push(item)
    else if (!stepIds.has(item.beforeStepId)) leading.push(item)
    else beforeStep.set(item.beforeStepId, [...(beforeStep.get(item.beforeStepId) ?? []), item])
  }
  const log: CodevalancheAgentRunLogItem[] = leading.map((item) => ({ type: "narration", narration: item }))
  for (const step of snapshot.steps) {
    for (const item of beforeStep.get(step.id) ?? []) log.push({ type: "narration", narration: item })
    log.push({ type: "step", step })
  }
  for (const item of trailing) log.push({ type: "narration", narration: item })
  return log
}

/** Which rows of one list are open; a row keeps its state while the list updates under it. */
function useOpenStepIds(): [ReadonlySet<string>, (stepId: string) => void] {
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(() => new Set())
  const toggle = useCallback((stepId: string) => {
    setOpenIds((current) => {
      const next = new Set(current)
      if (next.has(stepId)) next.delete(stepId)
      else next.add(stepId)
      return next
    })
  }, [])
  return [openIds, toggle]
}

function AgentRunStepList({ snapshot, live }: { snapshot: CodevalancheAgentRunStepsSnapshot; live: boolean }) {
  const [ownOpenIds, ownToggle] = useOpenStepIds()
  // COR-S: the step a search result points at is held open over the reader's own folds.
  const search = useCodevalancheStepSearchTarget(snapshot.runId)
  const heldStepId = search && isCodevalancheStepSearchHeldOpen(search, search.stepId) ? search.stepId : null
  const openIds = { has: (id: string) => id === heldStepId || ownOpenIds.has(id) }
  const toggle = useCallback((id: string) => {
    if (id === heldStepId) releaseCodevalancheStepSearchFold(id)
    else ownToggle(id)
  }, [heldStepId, ownToggle])
  const scrollerRef = useRef<HTMLDivElement>(null)
  // While the turn runs, the newest step stays in view -- unless the reader
  // has scrolled up to look at an older one.
  const followNewestRef = useRef(true)
  useEffect(() => {
    const scroller = scrollerRef.current
    if (!live || !scroller || !followNewestRef.current) return
    scroller.scrollTop = scroller.scrollHeight
  }, [live, snapshot])
  // Lot D — D3: while the turn runs its words are in the answer entry above;
  // once it ends they are shown here, between the steps they came between.
  const log = buildCodevalancheAgentRunLog(snapshot, !live)
  const omittedMessageCount = live ? 0 : snapshot.omittedNarrationCount ?? 0
  return (
    // 9 Oct 2026 ("exactly like Claude"): quiet rows straight under their
    // header, with no bordered box around them.
    <div className="mt-1" data-testid="codevalanche-agent-run-steps-body">
      {snapshot.omittedStepCount > 0 ? (
        <p className="px-2 pb-1 text-platform-caption text-[var(--cv-fg-muted)]">
          {studioT("studio.steps.omittedSteps", { count: snapshot.omittedStepCount })}
        </p>
      ) : null}
      {omittedMessageCount > 0 ? (
        <p className="px-2 pb-1 text-platform-caption text-[var(--cv-fg-muted)]">
          {studioT("studio.steps.omittedMessages", { count: omittedMessageCount })}
        </p>
      ) : null}
      <div
        ref={scrollerRef}
        // A running list is bounded so it never pushes the conversation away;
        // a finished turn's list is part of the transcript and scrolls with it.
        className={live ? "max-h-[420px] overflow-y-auto" : undefined}
        onScroll={(event) => {
          const target = event.currentTarget
          followNewestRef.current = target.scrollHeight - target.scrollTop - target.clientHeight < 24
        }}
      >
        <ol
          aria-label={studioT("studio.steps.listLabel")}
          data-testid="codevalanche-agent-run-steps-list"
          className="space-y-1"
          onKeyDown={moveFocusBetweenRows}
        >
          {log.map((entry) => entry.type === "step" ? (
            <AgentRunStepRow key={entry.step.id} step={entry.step} open={openIds.has(entry.step.id)} onToggle={toggle} runId={snapshot.runId}
              liveCommand={live && !snapshot.settled && entry.step.kind === "command" && entry.step.status === "running"}
              searchQuery={search?.stepId === entry.step.id ? search.query : null} />
          ) : (
            <AgentRunNarrationRow key={entry.narration.id} narration={entry.narration} />
          ))}
        </ol>
      </div>
    </div>
  )
}

/** Up/Down/Home/End move between the rows that open; Tab still walks them too. */
export function moveFocusBetweenRows(event: KeyboardEvent<HTMLOListElement>) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return
  const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-step-row]")]
  if (rows.length === 0) return
  const current = rows.indexOf(document.activeElement as HTMLButtonElement)
  const next = event.key === "Home"
    ? 0
    : event.key === "End"
      ? rows.length - 1
      : event.key === "ArrowDown"
        ? Math.min(rows.length - 1, current + 1)
        : Math.max(0, current < 0 ? 0 : current - 1)
  event.preventDefault()
  rows[next]?.focus()
}

export const AgentRunStepRow = memo(function AgentRunStepRow({
  step,
  open,
  onToggle,
  runId = null,
  liveCommand = false,
  recovered = false,
  searchQuery = null,
}: {
  step: CodevalancheAgentRunStep
  open: boolean
  liveCommand?: boolean
  /** A4: a failed attempt a later retry of the same step did: muted "Retried", not red. */
  recovered?: boolean
  onToggle: (stepId: string) => void
  /** 11 Oct 2026: the row's run, so a Claude Code agent's row can open to what it did. */
  runId?: string | null
  /** COR-S: this is the step a search result chose; the words searched are marked in what it printed. */
  searchQuery?: string | null
}) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const outputId = useId()
  const rowRef = useRef<HTMLLIElement>(null)
  useCodevalancheStepSearchLanding(rowRef, searchQuery !== null)
  const kind = presentKind(step)
  const Icon = kind.icon
  const kindLabel = studioT(kind.labelKey)
  // 11 Oct 2026: the harness's own description of the step reads first; the
  // command it stands for is the row's title and the top line of its detail.
  const description = liveCommand ? null : step.description?.trim() || null
  const command = description && step.label ? step.label : null
  const text = description || step.label || step.toolName || kindLabel
  // 9 Oct 2026 ("exactly like Claude"): the kind is a visible, muted word in
  // front of what the step acted on -- "Read file app/page.tsx", "Command npm
  // test" -- unless the kind is all the row has to say, or the row already
  // reads as a sentence (a description).
  const showsKind = !description && text !== kindLabel
  // Lot D — D3 (Q76): a subagent row names the agent, then what it was asked;
  // it opens to its whole task and what it returned.
  const subagent = step.kind === "subagent" ? step.subagent ?? null : null
  const subagentTask = subagent?.task?.split("\n").map((line) => line.trim()).find(Boolean) ?? null
  const showsSubagentTask = Boolean(subagentTask && subagentTask !== text)
  // 11 Oct 2026: a Claude Code agent's row opens to its task and its report,
  // never to the delivery receipt its tool result is.
  const claudeAgentId = step.kind === "subagent" && !subagent && runId && step.id.startsWith("claude:") ? step.id.slice("claude:".length) : null
  const hasOutput = Boolean(step.output) || step.outputHidden || Boolean(subagent?.task || subagent?.result) || Boolean(command) || Boolean(claudeAgentId)
  const running = step.status === "running"
  const nowMs = useNowMs(1000, { enabled: running && Boolean(step.startedAt) })
  const startedAtMs = step.startedAt ? Date.parse(step.startedAt) : Number.NaN
  const measuredMs = running && Number.isFinite(startedAtMs) ? Math.max(0, nowMs - startedAtMs) : step.durationMs
  // An instant step (a patch applied, a question asked) has no time worth reading.
  const durationMs = liveCommand || (measuredMs !== null && measuredMs >= MIN_SHOWN_STEP_DURATION_MS) ? measuredMs : null
  const rowClass = liveCommand ? `${ROW_CLASS} h-[var(--cv-control-md)]` : ROW_CLASS
  const content = (
    <>
      <Icon aria-hidden="true" className="size-[var(--cv-chat-icon-sm)] shrink-0 text-[var(--cv-fg-muted)]" />
      {showsKind ? (
        <span className="shrink-0 text-[var(--cv-fg-muted)]" data-testid="codevalanche-agent-run-step-kind">{kindLabel}</span>
      ) : null}
      <span
        // Only a command reads as code; a path, a URL or a search reads as words.
        className={`min-w-0 truncate ${step.kind === "command" && !description ? "font-mono" : ""} text-[var(--cv-fg-secondary)] ${showsSubagentTask ? "max-w-[45%] shrink-0" : "flex-1"}`}
        title={command ?? subagent?.path ?? text}
        data-testid="codevalanche-agent-run-step-label"
      >
        {text}
      </span>
      {showsSubagentTask ? (
        <span
          className="min-w-0 flex-1 truncate text-[var(--cv-fg-muted)]"
          title={subagentTask ?? undefined}
          data-testid="codevalanche-agent-run-subagent-task"
        >
          {subagentTask}
        </span>
      ) : null}
      <AgentRunStepStatus step={step} recovered={recovered} />
      {durationMs !== null && !codexCommandMayStillRun(step) ? (
        <span className="shrink-0 tabular-nums text-platform-caption text-[var(--cv-fg-muted)]">
          {liveCommand ? formatSharedDuration(durationMs, { style: "clock" }) : formatCodevalancheAgentRunStepDuration(durationMs)}
        </span>
      ) : null}
      {hasOutput ? (
        <DisclosureChevron open={open} size="sm" className="text-[var(--cv-fg-muted)]" />
      ) : (
        <span aria-hidden="true" className="w-[var(--cv-icon)] shrink-0" />
      )}
    </>
  )
  return (
    <li ref={rowRef} data-testid="codevalanche-agent-run-step" data-step-kind={step.kind} data-step-status={step.status} data-step-outcome={classifyCodevalancheAgentRunStepOutcome(step, recovered)}
      data-step-id={step.id} data-step-search-target={searchQuery !== null ? "true" : undefined}>
      {hasOutput ? (
        <Button variant="native" size="unstyled"
          type="button"
          data-step-row=""
          aria-expanded={open}
          aria-controls={outputId}
          title={studioT(open ? "studio.steps.hideOutput" : "studio.steps.showOutput")}
          onClick={() => onToggle(step.id)}
          className={`${rowClass} ui-hover-surface focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--codevalanche-brand-primary)]`}
        >
          {content}
        </Button>
      ) : (
        <div className={rowClass}>{content}</div>
      )}
      {liveCommand && !open && !step.outputHidden && step.output?.lines.length ? (
        <pre data-testid="codevalanche-agent-command-tail" className="ms-6 min-w-0 px-2 font-mono text-platform-caption leading-[1.5] text-[var(--cv-fg-muted)]">
          {step.output.lines.slice(-4).map((line, index) => <span key={index} className="block min-h-[1lh] truncate">{line}</span>)}
        </pre>
      ) : null}
      {step.review ? <AgentRunStepReviewNote review={step.review} /> : null}
      {hasOutput ? (
        <div id={outputId} hidden={!open}>
          {open ? (subagent
            ? <AgentRunSubagentDetail subagent={subagent} />
            : claudeAgentId && runId
              ? <AgentRunClaudeAgentDetail runId={runId} childId={claudeAgentId} running={running} />
              : <AgentRunStepOutput step={step} command={command} searchQuery={searchQuery} />) : null}
        </div>
      ) : null}
    </li>
  )
})

/**
 * Why the harness did not run a step: its automatic reviewer's verdict and
 * reason, as reported. Always visible under the row -- it is the answer to
 * "why did this fail?", not output to dig for.
 */
function AgentRunStepReviewNote({ review }: { review: NonNullable<CodevalancheAgentRunStep["review"]> }) {
  const denied = review.status.trim().toLowerCase() === "denied"
  const text = denied
    ? review.rationale
      ? studioT("studio.steps.review.deniedWithReason", { reason: review.rationale })
      : studioT("studio.steps.review.denied")
    : review.rationale
      ? studioT("studio.steps.review.notApprovedWithReason", { status: review.status, reason: review.rationale })
      : studioT("studio.steps.review.notApproved", { status: review.status })
  return (
    <p
      data-testid="codevalanche-agent-run-step-review"
      data-review-status={review.status}
      className="ml-6 mb-1 whitespace-pre-wrap break-words px-2 text-platform-caption leading-[1.5] text-[var(--cv-fg-muted)]"
    >
      {text}
    </p>
  )
}

/** Lot D — D3 (Q76): what a subagent was asked and what it returned, in its own words -- prose, flat on the canvas (§5b.1, 5 Dec 2026). */
function AgentRunSubagentDetail({ subagent }: { subagent: NonNullable<CodevalancheAgentRunStep["subagent"]> }) {
  return (
    <div
      data-testid="codevalanche-agent-run-subagent-detail"
      className="ml-6 mt-1 mb-1 space-y-1 px-2 py-1"
    >
      {subagent.task ? (
        <div>
          <p className="text-platform-caption font-medium text-[var(--cv-fg-muted)]">{studioT("studio.steps.subagent.task")}</p>
          <p className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-platform-caption leading-[1.5] text-[var(--codevalanche-neutral-800)]">
            {subagent.task}
          </p>
        </div>
      ) : null}
      {subagent.result ? (
        <div>
          <p className="text-platform-caption font-medium text-[var(--cv-fg-muted)]">{studioT("studio.steps.subagent.result")}</p>
          <p className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-platform-caption leading-[1.5] text-[var(--codevalanche-neutral-800)]">
            {subagent.result}
          </p>
        </div>
      ) : null}
    </div>
  )
}

/** 11 Oct 2026: a Claude Code agent's task and report, from the run's own record of it. */
function AgentRunClaudeAgentDetail({ runId, childId, running }: { runId: string; childId: string; running: boolean }) {
  const view = useCodevalancheSubagentTranscript(runId, childId, { watching: running })
  const transcript = view.transcript
  if (transcript && (transcript.prompt || transcript.report)) {
    return <AgentRunSubagentDetail subagent={{ path: null, task: transcript.prompt, result: transcript.report }} />
  }
  const settled = Boolean(transcript) || view.loadState === "error" || view.loadState === "missing"
  return (
    <p className="ml-6 mt-1 mb-1 flex items-center gap-2 text-platform-caption text-[var(--cv-fg-muted)]">
      {settled ? null : <Spinner size="sm" aria-hidden />}
      <span>{studioT(view.loadState === "error" ? "studio.steps.loadFailed"
        : view.loadState === "missing" ? "studio.core.subagentNoRecord" : !transcript ? "studio.steps.loading"
          : running ? "studio.core.subagentNothingYet" : "studio.core.subagentNothingToShow")}</span>
    </p>
  )
}

/**
 * F5: "Context compacted automatically · 154,000 tokens before", from what the harness reported.
 * #141: with what it left too, "Context compacted automatically (367k → 10k)".
 */
function describeCodevalancheNativeCompaction(text: string): string {
  const note = parseCodevalancheNativeCompactionNote(text)
  const label = studioT(note.trigger === "auto" ? "studio.steps.compaction.auto"
    : note.trigger === "manual" ? "studio.steps.compaction.manual" : "studio.steps.compaction")
  if (note.tokensBefore !== null && note.tokensAfter !== null) {
    return studioT("studio.steps.compaction.fromTo", { label, before: formatCodevalancheCompactTokens(note.tokensBefore), after: formatCodevalancheCompactTokens(note.tokensAfter) })
  }
  if (note.tokensAfter !== null) return `${label} · ${studioT("studio.steps.compaction.tokensAfter", { tokens: note.tokensAfter })}`
  return note.tokensBefore === null ? label
    : `${label} · ${studioT("studio.steps.compaction.tokensBefore", { tokens: note.tokensBefore })}`
}

/**
 * UPF 1.5, review E1-BUDGET F9: the run's own step or token limit, warned or
 * reached, in the person's language and with where to change it ("Close to
 * this run's step limit: 8,000 of 10,000. The limit only informs; the run
 * keeps going. ..."). n10 I2: a reached limit or budget never stops the run,
 * so the words never say it did.
 */
function describeCodevalancheAgentRunLimitNote(note: NonNullable<CodevalancheAgentRunNarration["runLimit"]>): string {
  if (note.scope === "workspace") { // UPF S4: the token budget the person set on the project
    const counts = { current: formatCodevalancheCompactTokens(note.current), limit: formatCodevalancheCompactTokens(note.limit) }
    return studioT(note.severity === "blocked" ? "studio.steps.workspaceBudget.tokensReached" : "studio.steps.workspaceBudget.tokensWarning", counts)
  }
  const where = studioT("studio.steps.runLimit.where")
  if (note.metric === "steps") {
    return studioT(note.severity === "blocked" ? "studio.steps.runLimit.stepsReached" : "studio.steps.runLimit.stepsWarning", { current: note.current, limit: note.limit, where })
  }
  return studioT(note.severity === "blocked" ? "studio.steps.runLimit.tokensReached" : "studio.steps.runLimit.tokensWarning", {
    current: formatCodevalancheCompactTokens(note.current),
    limit: formatCodevalancheCompactTokens(note.limit),
    where,
  })
}

function hasCodevalancheAgentRunCompaction(snapshot: CodevalancheAgentRunStepsSnapshot | null): boolean {
  return (snapshot?.narration ?? []).some((item) => item.kind === "compaction")
}

/**
 * #141 (12 Oct 2026): a compaction the harness reported is said in the
 * conversation, not only inside the folded steps: Claude Code compacted the
 * owner's session three times and nothing on screen said so. Folded, each one
 * is a quiet line under the steps' header; opened, it sits among the steps.
 */
function AgentRunCompactionMarkers({ snapshot }: { snapshot: CodevalancheAgentRunStepsSnapshot | null }) {
  const compactions = (snapshot?.narration ?? []).filter((item) => item.kind === "compaction")
  if (compactions.length === 0) return null
  return (
    <ul className="mt-1 space-y-1" data-testid="codevalanche-agent-run-compaction-markers">
      {compactions.map((item) => (
        <li key={item.id} data-testid="codevalanche-agent-run-compaction-marker" className="flex items-center gap-2 px-2 text-platform-caption leading-[1.5] text-[var(--cv-fg-muted)]">
          <FoldVertical aria-hidden="true" className="size-[var(--cv-icon)] shrink-0" />
          <p className="min-w-0 flex-1 break-words">{describeCodevalancheNativeCompaction(item.text)}</p>
        </li>
      ))}
    </ul>
  )
}

/**
 * Lot D — D3: something the turn said between its steps. The agent's words
 * read as the answer does (paragraphs, inline code); a message the person
 * steered in reads as their own message, on their side, where it entered.
 */
export function AgentRunNarrationRow({ narration }: { narration: CodevalancheAgentRunNarration }) {
  if (narration.kind === "warning") {
    return (
      <li data-testid="codevalanche-agent-run-warning" className="flex items-start gap-2 px-2 py-1">
        <Warning aria-hidden="true" className="mt-1 size-[var(--cv-icon)] shrink-0 text-[var(--cv-warning)]" />
        <span className="sr-only">{studioT("studio.steps.warning")}</span>
        <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-platform-caption leading-[1.5] text-[var(--cv-warning)]">
          {narration.runLimit ? describeCodevalancheAgentRunLimitNote(narration.runLimit) : narration.text}
        </p>
      </li>
    )
  }
  if (narration.kind === "compaction") {
    // F5: the harness compacted its own context; a quiet line, in plain words.
    return (
      <li data-testid="codevalanche-agent-run-compaction" className="flex items-center gap-2 px-2 py-1 text-platform-caption leading-[1.5] text-[var(--cv-fg-muted)]">
        <FoldVertical aria-hidden="true" className="size-[var(--cv-icon)] shrink-0" />
        <p className="min-w-0 flex-1 break-words">{describeCodevalancheNativeCompaction(narration.text)}</p>
      </li>
    )
  }
  if (narration.kind === "steer") {
    // A message the conversation shows (it names the Studio's message id) is
    // that bubble, never a second row here; one with no words of its own has
    // nothing to show (owner mockup, 24 Oct 2026). RETIRED HERE: the row "You
    // sent a message while the agent worked".
    if (narration.messageId || !narration.text.trim()) return null
    return (
      <li data-testid="codevalanche-agent-run-steer" className="flex justify-end px-2 py-1">
        <div className="max-w-[86%] rounded-[var(--cv-chat-radius)] rounded-br-[var(--cv-radius-control)] bg-[var(--cv-surface-raised)] px-3 py-2 text-left">
          <span className="sr-only">{studioT("studio.core.you")}</span>
          <p className="whitespace-pre-wrap break-words text-platform-caption leading-[1.5] text-[var(--codevalanche-neutral-700)]">
            {narration.text}
          </p>
        </div>
      </li>
    )
  }
  return (
    <li data-testid="codevalanche-agent-run-message" className="space-y-1 px-2 py-2">
      {narration.text.split(/\n{2,}/u).map((paragraph, index) => (
        <p
          key={index}
          className="whitespace-pre-wrap break-words text-platform-caption leading-[1.5] text-[var(--codevalanche-neutral-800)]"
        >
          {renderCodevalancheNarrationInline(paragraph)}
        </p>
      ))}
    </li>
  )
}

/**
 * The inline marks an agent's short narration uses: `code` and **bold**. The
 * rest is kept as written (line breaks included); no link is made clickable
 * here, so nothing in a log line can navigate the window.
 */
function renderCodevalancheNarrationInline(text: string): ReactNode[] {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/u).map((part, index) => {
    if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) {
      return (
        <code key={index} className="rounded-[var(--cv-radius-control)] bg-[var(--cv-surface-raised)] px-1 font-mono">
          {part.slice(1, -1)}
        </code>
      )
    }
    if (part.length > 4 && part.startsWith("**") && part.endsWith("**")) {
      return <strong key={index} className="font-semibold">{part.slice(2, -2)}</strong>
    }
    return part
  })
}

function quietStepOutcome(testId: string, label: string) {
  return <span className="inline-flex shrink-0 items-center text-platform-caption text-[var(--cv-fg-muted)]" data-testid={testId}>{label}</span>
}

export function AgentRunStepStatus({ step, recovered = false }: { step: CodevalancheAgentRunStep; recovered?: boolean }) {
  const asksThePerson = step.kind === "approval" || step.kind === "question"
  // A background launch receipt confirms the start only, even after the turn ends.
  if (codexCommandMayStillRun(step) || (step.status === "done" && step.background === "running")) {
    return (
      <span className="max-w-[50%] shrink-0 whitespace-normal text-platform-caption text-[var(--cv-fg-muted)]">
        {studioT("studio.planInChat.commandMayStillRun")}
      </span>
    )
  }
  if (step.status === "running" || step.status === "done") {
    // One mark for both states (UI library ToolStatusMark): when the step
    // finishes, the spinner turns into the check instead of being swapped out.
    const label = step.status === "done"
      ? studioT("studio.steps.status.done")
      : studioT(asksThePerson ? "studio.steps.status.waiting" : "studio.steps.status.running")
    return (
      <span className="inline-flex shrink-0 items-center" title={label}>
        <ToolStatusMark status={step.status} size="sm" />
        <span className="sr-only">{label}</span>
      </span>
    )
  }
  if (step.status === "stopped") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 text-platform-caption text-[var(--cv-fg-muted)]">
        <CircleSlash aria-hidden="true" className="size-[var(--cv-icon)]" />
        <span>{studioT("studio.steps.status.stopped")}</span>
      </span>
    )
  }
  // COR-E (T06): one classification for the row, its group and the saved history.
  const outcome = classifyCodevalancheAgentRunStepOutcome(step, recovered)
  // A4: a retried attempt that then succeeded, and a search that found nothing, answered the agent: muted, no red.
  if (outcome === "retried" || outcome === "no-matches") {
    const label = studioT(outcome === "retried" ? "studio.steps.status.retried" : "studio.steps.status.noMatches")
    return quietStepOutcome("codevalanche-agent-run-step-quiet-outcome", label)
  }
  // COR-E (T06): no answer and no evidence of failure -- neutral; the command and its raw output open below.
  if (outcome === "inconclusive") {
    return quietStepOutcome("codevalanche-agent-run-step-inconclusive", studioT("studio.steps.status.inconclusive"))
  }
  // A quiet probe and a broken build can share an exit code. Only the probe is muted.
  const exitCode = outcome === "exit-code" || outcome === "failed" ? readCodevalancheAgentRunStepExitCode(step) : null
  const exitLabel = exitCode === null ? null : studioT("studio.steps.exitCode", { code: String(exitCode) })
  if (outcome === "exit-code" && exitLabel !== null) {
    return quietStepOutcome("codevalanche-agent-run-step-exit-code", exitLabel)
  }
  const accessDenied = outcome === "access-denied"
  const label = exitLabel ?? studioT(
    accessDenied ? "studio.steps.status.accessDenied"
      : outcome === "denied" ? "studio.steps.status.denied"
      : outcome === "unanswered" ? "studio.steps.status.unanswered"
      : "studio.steps.status.failed",
  )
  const testId = accessDenied ? "codevalanche-agent-run-step-access-denied" : "codevalanche-agent-run-step-failed"
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-platform-caption text-[var(--cv-danger)]" data-testid={testId}>
      <StatusError aria-hidden="true" className="size-[var(--cv-icon)]" />
      <span>{label}</span>
    </span>
  )
}

/** COR-S: the searched words marked where they are in a step's text (case and accents aside). */
function SearchMarkedText({ text, query }: { text: string; query: string | null }) {
  const match = query ? findCodevalancheStepSearchMatch(text, query) : null
  if (!match) return <>{text}</>
  return (
    <>
      {text.slice(0, match.start)}
      <mark data-testid="codevalanche-step-search-match" className="bg-[var(--cv-surface-hover)] font-semibold text-[var(--codevalanche-neutral-900)]">
        {text.slice(match.start, match.end)}
      </mark>
      {text.slice(match.end)}
    </>
  )
}

function AgentRunStepOutput({ step, command = null, searchQuery = null }: { step: CodevalancheAgentRunStep; command?: string | null; searchQuery?: string | null }) {
  // 11 Oct 2026: the command a described row ran, whole, above what it printed.
  if (command) return <AgentRunCommandDetail step={step} command={command} searchQuery={searchQuery} />
  if (step.outputHidden) {
    return (
      <p className="ml-6 mt-1 mb-1 text-platform-caption text-[var(--cv-fg-muted)]">
        {studioT("studio.steps.outputHidden")}
      </p>
    )
  }
  const output = step.output
  if (!output) return null
  const note = output.omittedLineCount > 0
    ? studioT("studio.steps.omittedLines", { count: output.omittedLineCount })
    : null
  return (
    <div data-code-block="" className="ml-6 mt-1 mb-1 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)]">
      {note && output.omitted === "before" ? (
        <p className="px-2 pt-1 text-platform-caption text-[var(--cv-fg-muted)]">{note}</p>
      ) : null}
      <pre
        data-testid="codevalanche-agent-run-step-output"
        className="max-h-64 overflow-auto whitespace-pre-wrap break-words px-2 py-1 font-mono text-platform-caption leading-[1.5] text-[var(--codevalanche-neutral-800)]"
      >
        <SearchMarkedText text={output.lines.join("\n")} query={searchQuery} />
      </pre>
      {note && output.omitted === "after" ? (
        <p className="px-2 pb-1 text-platform-caption text-[var(--cv-fg-muted)]">{note}</p>
      ) : null}
    </div>
  )
}

function AgentRunCommandDetail({ step, command, searchQuery = null }: { step: CodevalancheAgentRunStep; command: string; searchQuery?: string | null }) {
  const output = step.outputHidden ? null : step.output
  // The words are marked once: in what it printed when they are there, else in the command.
  const markOutput = Boolean(searchQuery && output && findCodevalancheStepSearchMatch(output.lines.join("\n"), searchQuery))
  return (
    <div data-code-block="" className="ml-6 mt-1 mb-1 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)]">
      <p
        data-testid="codevalanche-agent-run-step-command"
        className={`whitespace-pre-wrap break-all px-2 py-1 font-mono text-platform-caption leading-[1.5] text-[var(--cv-fg-secondary)] ${output || step.outputHidden ? "border-b border-[var(--cv-border-subtle)]" : ""}`}
      >
        <SearchMarkedText text={command} query={markOutput ? null : searchQuery} />
      </p>
      {step.outputHidden ? (
        <p className="px-2 py-1 text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.steps.outputHidden")}</p>
      ) : output ? (
        <pre
          data-testid="codevalanche-agent-run-step-output"
          className="max-h-64 overflow-auto whitespace-pre-wrap break-words px-2 py-1 font-mono text-platform-caption leading-[1.5] text-[var(--codevalanche-neutral-800)]"
        >
          <SearchMarkedText text={output.lines.join("\n")} query={searchQuery} />
        </pre>
      ) : null}
    </div>
  )
}
