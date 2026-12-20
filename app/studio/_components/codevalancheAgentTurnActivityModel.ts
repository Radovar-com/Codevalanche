import type {
  CodevalancheAgentRunAnswerMark,
  CodevalancheAgentRunNarration,
  CodevalancheAgentRunStep,
  CodevalancheAgentRunStepsSnapshot,
} from "@/lib/agent/codevalancheAgentRunSteps"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import {
  classifyCodevalancheAgentRunStep,
  formatCodevalancheAgentRunStepsSummary,
  type CodevalancheAgentRunStepsSummaryKind,
} from "./codevalancheAgentRunStepsSummary"

/**
 * 13 Oct 2026 (lane A; owner, comparing 0.2.9312 with the Codex app: "we are
 * not like Codex"): ONE TURN, IN THE ORDER IT HAPPENED.
 *
 * A turn used to read as one "Worked for 2m 47s" line above the whole answer,
 * every step behind it. Here the answer's words and the steps are laid out
 * the way the turn produced them: what the agent said, then "Ran 3 commands",
 * then what it said next. Nothing is invented and nothing is dropped:
 *
 *   - every step of the snapshot is in exactly one group;
 *   - every character of the answer is in exactly one text piece (the pieces
 *     are cuts of the body, never rewrites), so a cut that cannot be placed
 *     only moves words, it never hides them;
 *   - what the turn said that the answer does not hold (a harness warning, a
 *     compaction, an older turn's in-between messages, a steer no message of
 *     the conversation names) is a row where it happened;
 *   - a message the person steered in is the conversation's own turn, not a
 *     row of the answer as well (`isCodevalancheAgentTurnConversationSteer`).
 *
 * WHERE THE ANSWER'S WORDS SAT. A finished turn's snapshot carries one mark
 * per agent message its answer holds (`answerMarks`: first and last words,
 * the first step after it). A running turn's answer entry holds every message
 * so far, and its snapshot still narrates them, so the narration is the marks.
 * A mark is found in the body by its words (whitespace-tolerant, in order);
 * one that is not found leaves its words with the piece before it.
 *
 * Consecutive steps of one family share a row ("Read 2 files and searched
 * once"); a subagent and a question are always rows of their own.
 */

export type CodevalancheAgentTurnActivityFamily =
  | "command"
  | "explore"
  | "edit"
  | "web"
  | "browser"
  | "computer"
  | "tool"
  | "approval"
  | "subagent"
  | "question"

export type CodevalancheAgentTurnActivityItem =
  /** A cut of the answer body: `body.slice(start, start + text.length) === text`. */
  | { type: "text"; id: string; text: string; start: number }
  | {
    type: "group"
    id: string
    family: CodevalancheAgentTurnActivityFamily
    steps: CodevalancheAgentRunStep[]
    liveCommand?: true
    /** Kept on a compact subset so a successful retry still explains the earlier failure. */
    originalSteps?: CodevalancheAgentRunStep[]
  }
  | { type: "narration"; id: string; narration: CodevalancheAgentRunNarration }

export type CodevalancheAgentTurnActivityTimeline = {
  items: CodevalancheAgentTurnActivityItem[]
  omittedStepCount: number
  omittedNarrationCount: number
  /** Where each message the person steered in was taken in: the item index it came before. Only when there is one. */
  steers?: Array<{ messageId: string; index: number }>
}

type ActivitySnapshot = Pick<CodevalancheAgentRunStepsSnapshot, "steps" | "narration" | "settled" | "omittedStepCount" | "omittedNarrationCount" | "answerMarks">

const MARK_CHARS = 80

const FAMILY_BY_SUMMARY_KIND: Readonly<Record<CodevalancheAgentRunStepsSummaryKind, CodevalancheAgentTurnActivityFamily>> = {
  commands: "command",
  backgroundStarted: "command",
  backgroundFinished: "command",
  filesRead: "explore",
  searches: "explore",
  filesEdited: "edit",
  filesCreated: "edit",
  filesDeleted: "edit",
  filesPending: "edit",
  filesUnchanged: "edit",
  webSearches: "web",
  pagesFetched: "web",
  browser: "browser",
  computerUse: "computer",
  questions: "question",
  approvals: "approval",
  tools: "tool",
  subagents: "subagent",
}

const SINGLE_ROW_FAMILIES: ReadonlySet<CodevalancheAgentTurnActivityFamily> = new Set(["subagent", "question"])

function familyOfCodevalancheAgentRunStep(step: CodevalancheAgentRunStep): CodevalancheAgentTurnActivityFamily {
  return FAMILY_BY_SUMMARY_KIND[classifyCodevalancheAgentRunStep(step)] ?? "tool"
}

type Anchor =
  | { kind: "narration"; narration: CodevalancheAgentRunNarration; beforeStepId: string | null }
  | { kind: "text"; index: number; beforeStepId: string | null }

type PlacedMark = { mark: CodevalancheAgentRunAnswerMark; start: number; end: number | null }

export function buildCodevalancheAgentTurnActivityTimeline(input: {
  snapshot: ActivitySnapshot
  /** The answer entry's body, exactly as it is drawn. */
  body: string
}): CodevalancheAgentTurnActivityTimeline {
  const { snapshot, body } = input
  const narration = snapshot.narration ?? []
  const answerMarks = snapshot.answerMarks ?? []
  let marks: CodevalancheAgentRunAnswerMark[]
  let rowNarration: CodevalancheAgentRunNarration[]
  if (answerMarks.length > 0) {
    ({ marks, rows: rowNarration } = promoteCodevalancheAgentTurnLeadNarration(body, narration, answerMarks))
  } else if (!snapshot.settled) {
    // A running turn: the answer entry holds every message written so far.
    marks = []
    let afterNarrationId: string | null = null
    for (const item of narration) {
      if (item.kind !== "message") {
        afterNarrationId = item.id
        continue
      }
      const characters = Array.from(item.text)
      if (characters.length === 0) continue
      marks.push({
        head: characters.slice(0, MARK_CHARS).join(""),
        tail: characters.slice(-MARK_CHARS).join(""),
        beforeStepId: item.beforeStepId,
        afterNarrationId,
      })
    }
    rowNarration = narration.filter((item) => item.kind !== "message")
  } else {
    // A finished turn with no mark (a snapshot from before them): its messages are rows, the answer ends it --
    // except the ones the answer holds (COR-V, 1.1.78.6 T01: the streamed lead of a steered answer), placed as marks.
    ({ marks, rows: rowNarration } = promoteCodevalancheAgentTurnLeadNarration(body, narration, []))
  }

  const placed = placeMarks(body, marks)
  const texts: Array<{ text: string; start: number }> = []
  let rest: { text: string; start: number } | null = null
  if (placed.length === 0) {
    if (body.trim()) rest = { text: body, start: 0 }
  } else {
    placed.forEach((entry, index) => {
      const start = index === 0 ? 0 : entry.start
      const next = placed[index + 1]
      const stop = next ? next.start : entry.end !== null && body.slice(entry.end).trim() ? entry.end : body.length
      texts.push({ text: body.slice(start, stop), start })
    })
    const last = placed[placed.length - 1]!
    if (last.end !== null && body.slice(last.end).trim()) rest = { text: body.slice(last.end), start: last.end }
  }

  // The turn's own order: each placed mark right after the narration item it followed.
  const sequence: Anchor[] = rowNarration.map((item) => ({ kind: "narration", narration: item, beforeStepId: item.beforeStepId }))
  placed.forEach((entry, index) => {
    const anchor: Anchor = { kind: "text", index, beforeStepId: entry.mark.beforeStepId }
    const after = entry.mark.afterNarrationId
      ? sequence.findIndex((item) => item.kind === "narration" && item.narration.id === entry.mark.afterNarrationId)
      : -1
    let position = after + 1
    while (sequence[position]?.kind === "text") position += 1
    sequence.splice(position, 0, anchor)
  })

  // Then among the steps: before the first step that came after it; one whose
  // step is no longer carried was earlier than every step shown, so it leads.
  const stepIds = new Set(snapshot.steps.map((step) => step.id))
  const leading: Anchor[] = []
  const trailing: Anchor[] = []
  const beforeStep = new Map<string, Anchor[]>()
  for (const anchor of sequence) {
    if (anchor.beforeStepId === null) trailing.push(anchor)
    else if (!stepIds.has(anchor.beforeStepId)) leading.push(anchor)
    else beforeStep.set(anchor.beforeStepId, [...(beforeStep.get(anchor.beforeStepId) ?? []), anchor])
  }

  const items: CodevalancheAgentTurnActivityItem[] = []
  const steers: Array<{ messageId: string; index: number }> = []
  let group: Extract<CodevalancheAgentTurnActivityItem, { type: "group" }> | null = null
  const pushAnchor = (anchor: Anchor) => {
    // Kept in the order above (words after it still follow it), drawn by the conversation.
    if (anchor.kind === "narration" && isCodevalancheAgentTurnConversationSteer(anchor.narration)) {
      steers.push({ messageId: anchor.narration.messageId!, index: items.length })
      group = null
      return
    }
    group = null
    if (anchor.kind === "narration") {
      items.push({ type: "narration", id: `narration:${anchor.narration.id}`, narration: anchor.narration })
      return
    }
    const text = texts[anchor.index]
    if (text && text.text.trim()) items.push({ type: "text", id: `text:${anchor.index}`, text: text.text, start: text.start })
  }
  leading.forEach(pushAnchor)
  for (const step of snapshot.steps) {
    for (const anchor of beforeStep.get(step.id) ?? []) pushAnchor(anchor)
    const family = familyOfCodevalancheAgentRunStep(step)
    const current = group as Extract<CodevalancheAgentTurnActivityItem, { type: "group" }> | null
    const liveCommand = !snapshot.settled && step.kind === "command" && step.status === "running"
    if (!liveCommand && current && current.family === family && !SINGLE_ROW_FAMILIES.has(family)) {
      current.steps.push(step)
      continue
    }
    const next: Extract<CodevalancheAgentTurnActivityItem, { type: "group" }> = { type: "group", id: `group:${step.id}`, family, steps: [step] }
    if (liveCommand) next.liveCommand = true
    items.push(next)
    group = liveCommand ? null : next
  }
  trailing.forEach(pushAnchor)
  if (rest) items.push({ type: "text", id: "text:rest", text: rest.text, start: rest.start })

  return {
    items,
    omittedStepCount: snapshot.omittedStepCount,
    omittedNarrationCount: snapshot.omittedNarrationCount ?? 0,
    ...(steers.length > 0 ? { steers } : {}),
  }
}

/** One stretch of a run that steered messages split: offsets in the whole answer, and the messages around it. */
export type CodevalancheAgentTurnActivityWindow = {
  readonly start: number
  readonly end: number
  readonly afterSteer: { readonly id: string; readonly createdAt: string } | null
  readonly beforeSteer: { readonly id: string; readonly createdAt: string } | null
}

/**
 * Maintainer, 5 Dec 2026 (1.1.78.2): "the order is messed up". A message he sent
 * while the agent worked stood ABOVE the run's whole step list, because a
 * piece of an answer that a steer split drew no steps and the list stood at
 * the bottom of the conversation. Each piece now draws its own stretch of the
 * turn, in the order it happened: its words (cut by the piece's offsets, so no
 * character is lost or shown twice) and the steps between the message that
 * opens it and the one that closes it. Where the run took a message in is the
 * steer in its narration; a message the run has not named yet is placed by
 * the time it was sent against the steps' start times.
 */
export function sliceCodevalancheAgentTurnActivityTimeline(
  timeline: CodevalancheAgentTurnActivityTimeline,
  window: CodevalancheAgentTurnActivityWindow,
): CodevalancheAgentTurnActivityTimeline {
  const { items } = timeline
  const boundary = (steer: { readonly id: string; readonly createdAt: string }): number => {
    const named = timeline.steers?.find((entry) => steer.id === entry.messageId || steer.id.endsWith(`:${entry.messageId}`))
    if (named) return named.index
    const sentAt = Date.parse(steer.createdAt)
    if (Number.isFinite(sentAt)) {
      const later = items.findIndex((item) => {
        const startedAt = item.type === "group" ? Date.parse(item.steps[0]?.startedAt ?? "") : NaN
        return Number.isFinite(startedAt) && startedAt > sentAt
      })
      if (later >= 0) return later
    }
    return items.length
  }
  const from = window.afterSteer ? boundary(window.afterSteer) : 0
  const to = Math.max(from, window.beforeSteer ? boundary(window.beforeSteer) : items.length)
  const sliced: CodevalancheAgentTurnActivityItem[] = []
  items.forEach((item, index) => {
    if (item.type !== "text") {
      if (index >= from && index < to) sliced.push(item)
      return
    }
    const start = Math.max(item.start, window.start)
    const end = Math.min(item.start + item.text.length, window.end)
    if (end <= start) return
    const text = item.text.slice(start - item.start, end - item.start)
    if (text.trim()) sliced.push({ ...item, text, start: start - window.start })
  })
  const first = window.afterSteer === null
  return { items: sliced, omittedStepCount: first ? timeline.omittedStepCount : 0, omittedNarrationCount: first ? timeline.omittedNarrationCount : 0 }
}

/**
 * Owner, EXE 0.2.9416 (14 Oct 2026): "When I send a steer message, two
 * messages appear immediately in the conversation. Later, when the model
 * answers, one of them disappears." ONE MESSAGE, ONE BUBBLE.
 *
 * The Studio gives a steered message one id. The steer route (and the queue's
 * Steer) records it as the conversation's own turn,
 * `desktop-run-steer:<runId>:<id>`, before it answers "delivered", and the
 * composer shows that turn under that id from then on: under the live answer,
 * between the answer's pieces once the model answers it, and after a reload.
 * The harness's delivery record and Codex's echo carry the same id back into
 * the run, so the turn's narration names it (`messageId`). A steer narration
 * that names it is that turn: the answer does not draw it again. It used to,
 * as a bubble of its own -- from the delivery record on, before the route
 * had even answered -- until the model's next words cut the answer and its
 * steps were no longer drawn inside it.
 *
 * Only a steer no id names (an echo nothing the Studio sent can claim) stays
 * a row of the turn: no message of the conversation shows it.
 */
function isCodevalancheAgentTurnConversationSteer(narration: CodevalancheAgentRunNarration): boolean {
  return narration.kind === "steer" && Boolean(narration.messageId)
}

/** True when the timeline has something besides the answer's words: worth drawing instead of the plain answer. */
export function hasCodevalancheAgentTurnActivity(timeline: CodevalancheAgentTurnActivityTimeline): boolean {
  return timeline.items.some((item) => item.type !== "text") || timeline.omittedStepCount > 0
}

/**
 * Mandate "ordinea mesajelor" (5 Dec 2026, T01, agent D): a finished turn that
 * a steered message split keeps its earlier words in the answer it draws (the
 * streamed lead, `steerSegmentLead`), while its snapshot still narrates them as
 * messages -- Codex keeps only its LAST item as the answer. ALFA then stood
 * twice above the message after the run ended and after a reload: once as a
 * narrated row, once as the answer's words. A narrated message whose words the
 * body holds before the answer's own first mark is a mark of the body, placed
 * where it was written; only words the body does not hold stay rows.
 * COR-V (1.1.78.6, T01 with Claude): the same when the settled steps carry no
 * marks at all -- then anywhere in the body, in order.
 */
function promoteCodevalancheAgentTurnLeadNarration(
  body: string,
  narration: readonly CodevalancheAgentRunNarration[],
  answerMarks: readonly CodevalancheAgentRunAnswerMark[],
): { marks: CodevalancheAgentRunAnswerMark[]; rows: CodevalancheAgentRunNarration[] } {
  // Without marks of its own the whole answer may hold narrated words; with them, only what lies before the first.
  const first = answerMarks.length > 0 ? placeMarks(body, answerMarks)[0] : { start: body.length }
  if (!first || first.start === 0) return { marks: [...answerMarks], rows: [...narration] }
  const lead: CodevalancheAgentRunAnswerMark[] = []
  const rows: CodevalancheAgentRunNarration[] = []
  const rowBefore = new Map<string, string | null>()
  let lastRowId: string | null = null
  let cursor = 0
  for (const item of narration) {
    const words = item.kind === "message" && item.text.trim() ? findWords(body, item.text, cursor) : null
    if (words && words.end <= first.start) {
      const characters = Array.from(item.text.trim())
      lead.push({ head: characters.slice(0, MARK_CHARS).join(""), tail: characters.slice(-MARK_CHARS).join(""), beforeStepId: item.beforeStepId, afterNarrationId: lastRowId })
      rowBefore.set(item.id, lastRowId)
      cursor = words.end
      continue
    }
    rows.push(item)
    lastRowId = item.id
  }
  if (lead.length === 0) return { marks: [...answerMarks], rows }
  const answer = answerMarks.map((mark) => mark.afterNarrationId !== null && rowBefore.has(mark.afterNarrationId)
    ? { ...mark, afterNarrationId: rowBefore.get(mark.afterNarrationId)! }
    : mark)
  return { marks: [...lead, ...answer], rows }
}

/** Each mark found in the body, in order, by its words; a mark that is not found is skipped. */
function placeMarks(body: string, marks: readonly CodevalancheAgentRunAnswerMark[]): PlacedMark[] {
  const placed: PlacedMark[] = []
  let cursor = 0
  for (const mark of marks) {
    const head = findWords(body, mark.head, cursor)
    if (!head) continue
    const tail = findWords(body, mark.tail, head.start)
    const end = tail && tail.end >= head.end ? tail.end : null
    placed.push({ mark, start: head.start, end })
    cursor = end ?? head.end
  }
  return placed
}

/** Where `words` next appear in `text` from `from`, any run of whitespace matching any other. */
function findWords(text: string, words: string, from: number): { start: number; end: number } | null {
  const tokens = words.trim().split(/\s+/u).filter(Boolean)
  if (tokens.length === 0) return null
  const pattern = new RegExp(tokens.map(escapeRegExp).join("\\s+"), "gu")
  pattern.lastIndex = from
  const match = pattern.exec(text)
  return match ? { start: match.index, end: match.index + match[0].length } : null
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
}

/**
 * The row's words: "Read src/config.ts", "Edited app.ts", the harness's own
 * description of a lone step ("Runs the config tests"), or what the steps did
 * ("Ran 3 commands", "Read 2 files and searched once"). Never a raw command:
 * the command is one click away, in the opened row.
 */
export function describeCodevalancheAgentTurnActivityGroup(steps: readonly CodevalancheAgentRunStep[]): string {
  if (steps.length === 1) {
    const step = steps[0]!
    const name = step.label.trim()
    if (step.kind === "file_read" && name) return studioT("studio.activity.turn.readFile", { name })
    if (step.kind === "file_edit" && name) {
      // Astra's Linux audit, 17 Dec 2026: never "Created" before the harness says it was.
      if (step.status === "running" || step.status === "stopped") return studioT("studio.activity.turn.pendingFile", { name })
      if (step.status === "failed") return studioT("studio.activity.turn.unchangedFile", { name })
      return studioT(step.fileAction === "create" ? "studio.activity.turn.createdFile"
        : step.fileAction === "delete" ? "studio.activity.turn.deletedFile" : "studio.activity.turn.editedFile", { name })
    }
    const description = step.description?.trim()
    if (description) return description
  }
  return formatCodevalancheAgentRunStepsSummary(steps)
}

/**
 * Plan in chat (Maintainer, 7 Dec 2026, variant A): what of a turn stands in the
 * conversation and what waits one click away.
 *
 *  - While the agent works (2.2) its words stay where they were said; the step
 *    rows ("Ran 3 commands", "Edited ...") do not stand in the conversation:
 *    a click on the status line shows them under it, in order.
 *  - Once it ends (2.3) its final answer stands. Routine work folds under one line.
 *    Changes, warnings, steers, reviews and steps without a confirmed success stay visible.
 *  - Never folded (2.4): a question to the person and an approval, and the
 *    words right before a question, so their trace stays where the person
 *    answered. The stopping error, media, produced files, the changes card and
 *    background work are drawn outside the turn's timeline and never fold.
 *
 * `shown` and `folded` keep the timeline's own order; together they hold every
 * step exactly once. A mixed group can contribute to both lists.
 */
export type CodevalancheAgentTurnFold = {
  shown: CodevalancheAgentTurnActivityItem[]
  folded: CodevalancheAgentTurnActivityItem[]
}

function isQuestion(item: CodevalancheAgentTurnActivityItem | undefined): boolean {
  return item?.type === "group" && item.family === "question"
}

/** A question to the person or an approval: never behind a line. */
function asksThePerson(item: CodevalancheAgentTurnActivityItem): boolean {
  return item.type === "group" && (item.family === "question" || item.family === "approval")
}

export function foldCodevalancheAgentTurnActivity(
  timeline: CodevalancheAgentTurnActivityTimeline,
  input: { running: boolean; hasPlan?: boolean },
): CodevalancheAgentTurnFold {
  const shown: CodevalancheAgentTurnActivityItem[] = []
  const folded: CodevalancheAgentTurnActivityItem[] = []
  if (input.running) {
    for (const item of timeline.items) (item.type === "group" && !asksThePerson(item) ? folded : shown).push(item)
    return { shown, folded }
  }
  // 2.9: a turn that used no tool and wrote no plan has nothing to fold: no line.
  if (!input.hasPlan && !timeline.items.some((item) => item.type === "group")) return { shown: [...timeline.items], folded }
  // 2.3: once the turn ends its final answer -- the last words it wrote -- stands;
  // the words in between and the rows fold under one line.
  const finalText = [...timeline.items].reverse().find((item) => item.type === "text") ?? null
  // 2.4: what asked the person, and the words that led to the question, stay
  // where the person answered them.
  const items = timeline.items
  const stays = (item: CodevalancheAgentTurnActivityItem, index: number) => item === finalText || asksThePerson(item)
    || (item.type === "text" && isQuestion(items[index + 1]))
    || (item.type === "narration" && (item.narration.kind === "warning" || item.narration.kind === "steer"))
  items.forEach((item, index) => {
    if (stays(item, index)) {
      shown.push(item)
    } else if (item.type === "group") {
      // One failed command among many successes must still name the command.
      const visible: CodevalancheAgentRunStep[] = []
      const routine: CodevalancheAgentRunStep[] = []
      for (const step of item.steps) {
        const keep = step.kind === "file_edit" || step.status !== "done" || step.review || step.background === "running"
        if (keep) visible.push(step)
        else routine.push(step)
      }
      if (visible.length) shown.push(visible.length === item.steps.length ? item : { ...item, steps: visible, originalSteps: item.steps })
      if (routine.length) folded.push(routine.length === item.steps.length ? item : { ...item, steps: routine })
    } else {
      folded.push(item)
    }
  })
  return { shown, folded }
}

/** One plan step of a finished turn, marked where the turn stopped or failed on it. */
export type CodevalancheFinishedPlanStep = {
  id: string
  title: string
  state: "pending" | "in_progress" | "done"
  mark: "stopped" | "failed" | null
}

export type CodevalancheFinishedTurn = {
  /** "Worked for 6m 40s · 5 of 5 steps" -- the line the work folds under. */
  line: string
  steps: CodevalancheFinishedPlanStep[]
  /** An unfinished plan stays open under the line (2.5); a complete one folds. */
  planOpen: boolean
}

/**
 * Plan in chat 2.3 (Maintainer, 7 Dec 2026, variant A): the line a finished turn's
 * work folds under -- "Worked for 6m 40s · 5 of 5 steps", or "Worked for
 * 6m 40s" without a plan.
 */
export function describeCodevalancheFinishedTurn(input: {
  durationLabel: string
  outcome: "succeeded" | "failed" | "stopped" | "interrupted" | null
  steps: readonly { id: string; title: string; state: "pending" | "in_progress" | "done" }[] | null | undefined
  /** 4.4: a later piece of a turn the person's message split continues it. */
  continued?: boolean
}): CodevalancheFinishedTurn {
  const steps: CodevalancheFinishedPlanStep[] = (input.steps ?? []).map((step) => ({ id: step.id, title: step.title, state: step.state, mark: null }))
  const done = steps.filter((step) => step.state === "done").length
  // 2.6: the step the turn was on when it ended early says how it ended.
  // 2.7: a failed turn marks the step it failed on; its error card stays outside the fold.
  const mark = input.outcome === "stopped" ? "stopped" as const : input.outcome === "failed" ? "failed" as const : null
  const current = mark ? steps.find((step) => step.state === "in_progress") ?? steps.find((step) => step.state !== "done") : undefined
  if (current && mark) current.mark = mark
  const line = input.outcome === "stopped"
    ? studioT("studio.planInChat.stoppedAfter", { duration: input.durationLabel })
    : input.outcome === "failed"
    ? studioT("studio.steps.failedAfter", { duration: input.durationLabel })
    : input.continued
    ? steps.length > 0
      ? studioT("studio.planInChat.continuedForSteps", { duration: input.durationLabel, done, total: steps.length })
      : studioT("studio.planInChat.continuedFor", { duration: input.durationLabel })
    : steps.length > 0
    ? studioT("studio.planInChat.workedForSteps", { duration: input.durationLabel, done, total: steps.length })
    : studioT("studio.steps.workedFor", { duration: input.durationLabel })
  // 2.5: a plan the turn did not finish stays open under the line.
  return { line, steps, planOpen: done < steps.length }
}

/**
 * Plan in chat 4.4 (Maintainer, 7 Dec 2026, variant A): one piece of a turn that a
 * message the person sent split. The first piece "Worked for 2m 10s" (until
 * the message), a later one "Continued for 4m 30s", the last with the plan's
 * count; only the last piece says how the turn ended. A piece's time runs
 * from the message that opens it (or the turn's first step) to the message
 * that closes it (or the turn's end); it is as exact as the step times.
 */
export function describeCodevalancheFinishedTurnPiece(input: {
  timeline: CodevalancheAgentTurnActivityTimeline
  window: Pick<CodevalancheAgentTurnActivityWindow, "afterSteer" | "beforeSteer">
  durationMs: number
  outcome: "succeeded" | "failed" | "stopped" | "interrupted" | null
  steps: Parameters<typeof describeCodevalancheFinishedTurn>[0]["steps"]
  formatDuration: (ms: number) => string
}): CodevalancheFinishedTurn {
  const starts = input.timeline.items.flatMap((item) => item.type === "group" ? item.steps.map((step) => Date.parse(step.startedAt ?? "")) : [])
    .filter((value) => Number.isFinite(value))
  const turnStart = starts.length > 0 ? Math.min(...starts) : NaN
  const sentAt = (steer: { readonly createdAt: string } | null) => (steer ? Date.parse(steer.createdAt) : NaN)
  const from = input.window.afterSteer ? sentAt(input.window.afterSteer) : turnStart
  const to = input.window.beforeSteer ? sentAt(input.window.beforeSteer) : turnStart + input.durationMs
  const pieceMs = Number.isFinite(from) && Number.isFinite(to) ? Math.max(0, to - from) : input.durationMs
  const last = input.window.beforeSteer === null
  return describeCodevalancheFinishedTurn({
    durationLabel: input.formatDuration(pieceMs),
    outcome: last ? input.outcome : "succeeded",
    steps: last ? input.steps : null,
    continued: input.window.afterSteer !== null,
  })
}
