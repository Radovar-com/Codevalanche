import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentRunLimitNote } from "./codevalancheAgentRunLimitPolicy.ts"

export const CODEVALANCHE_AGENT_RUN_STEPS_FORMAT = "codevalanche.agent_run_steps.v1" as const

/** Native wording projection; approved-review notifications are not warnings. */
export function readCodevalancheNativeHarnessWarning(eventType: string, raw: Record<string, unknown>): string | null {
  const text = (value: unknown) => typeof value === "string" ? value.trim() : ""
  const message = eventType === "configWarning" || eventType === "deprecationNotice"
    ? [text(raw.summary), text(raw.details)].filter(Boolean).join("\n") : text(raw.message)
  if (!message || (eventType === "guardianWarning" && /^Automatic approval review approved\b/u.test(message))) return null
  // f105 (20 Nov 2026): Codex's note that it has no catalogue entry for the model
  // (a local server, a custom provider) is for its own log, not a step of the turn.
  return CODEX_FALLBACK_MODEL_METADATA.test(message) ? null : message
}
const CODEX_FALLBACK_MODEL_METADATA = /^Model metadata for `[^`\n]*` not found\b/u

/**
 * F2 (owner, 14 Oct 2026): the identity of a native warning's words, so the
 * same words are said once. Codex 0.156.1 says a configuration warning when
 * its app-server starts (`configWarning`, the whole text in `summary`) and the
 * same words when the thread starts (`warning`, in `message`); spacing is the
 * only difference a reader would not see.
 */
export function readCodevalancheNativeHarnessWarningKey(text: string): string {
  return text.replace(/\s+/gu, " ").trim()
}

/**
 * F2: "Codex is ignoring 1 unrecognized configuration setting…" was said twice
 * after every answer. A turn says words it already said once (live, and when
 * read back from its journal); different words are said. A reviewer's verdicts
 * stay one per command they name. Returns the text to say, or null.
 */
export function createCodevalancheNativeWarningOnce(): (eventType: string, text: string | null) => string | null {
  const said = new Set<string>()
  return (eventType, text) => {
    if (!text || eventType === "guardianWarning") return text
    const key = readCodevalancheNativeHarnessWarningKey(text)
    if (said.has(key)) return null
    said.add(key)
    return text
  }
}

/**
 * F5: a context compaction the harness itself reported, as a `compaction`
 * narration item's text: its trigger (`auto`, `manual`, or `unknown`) and,
 * when reported, the tokens the context held before it ("auto 154000").
 * Claude Code's `system/compact_boundary` names both (`compact_metadata`);
 * Codex's `contextCompaction` item names neither. #141 (12 Oct 2026): and the
 * tokens it left, when known (Claude Code's `post_tokens`; Codex's token-usage
 * reading during it), so the marker reads "367k → 10k": "auto 367236 10091",
 * with `-` for an unknown before ("unknown - 31000").
 */
export type CodevalancheNativeCompactionNote = {
  trigger: "auto" | "manual" | null
  tokensBefore: number | null
  tokensAfter?: number | null
}

export function formatCodevalancheNativeCompactionNote(note: CodevalancheNativeCompactionNote): string {
  const after = note.tokensAfter ?? null
  return [note.trigger ?? "unknown", note.tokensBefore ?? (after === null ? "" : "-"), after ?? ""].join(" ").trim()
}

export function parseCodevalancheNativeCompactionNote(text: string): Required<CodevalancheNativeCompactionNote> {
  const [trigger, before, after] = text.trim().split(/\s+/u)
  const count = (value: string | undefined) => { const tokens = Number(value); return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null }
  return {
    trigger: trigger === "auto" || trigger === "manual" ? trigger : null,
    tokensBefore: count(before),
    tokensAfter: count(after),
  }
}

/** Claude Code's own compaction frame, as a note; null for any other frame. */
export function readClaudeCompactBoundaryNote(frame: Record<string, unknown>): string | null {
  if (frame.type !== "system" || frame.subtype !== "compact_boundary") return null
  const metadata = frame.compact_metadata && typeof frame.compact_metadata === "object"
    ? frame.compact_metadata as Record<string, unknown> : {}
  return formatCodevalancheNativeCompactionNote(parseCodevalancheNativeCompactionNote(`${String(metadata.trigger)} ${String(metadata.pre_tokens)} ${String(metadata.post_tokens)}`))
}

/** Every bound in one place, so the route and the conversation agree on them. */
export const CODEVALANCHE_AGENT_RUN_STEP_LIMITS = Object.freeze({
  /** Rows kept; the oldest finished rows leave first and are counted. */
  steps: 300,
  /** Lines of output a row keeps (the last ones; the first ones for a diff or a file read). */
  outputLines: 40,
  /** Characters of one output line. */
  lineChars: 300,
  /** Characters of a row's label. */
  labelChars: 400,
  /** Output characters one snapshot carries; the oldest rows lose theirs first. */
  snapshotOutputChars: 400_000,
  /** Lane D3: narration items kept (messages and steered messages); the oldest leave first. */
  narrationItems: 200,
  /** Lane D3: characters of one narration item. */
  narrationChars: 4_000,
  /** Lane D3: narration characters one snapshot carries; the oldest items leave first. */
  snapshotNarrationChars: 120_000,
  /** Lane D3: characters of a subagent's task and of what it returned. */
  subagentTextChars: 4_000,
  /** Characters of an automatic reviewer's reason for not approving a step. */
  reviewRationaleChars: 2_000,
})

export type CodevalancheAgentRunStepKind =
  | "command"
  | "file_read"
  | "file_edit"
  | "search"
  | "web"
  | "browser"
  | "computer_use"
  | "question"
  | "approval"
  | "tool"
  /** Lane D3: one delegated agent (a Codex subagent), with its waits folded in. */
  | "subagent"

/** `stopped`: still open when the run ended, so neither done nor failed is known. */
export type CodevalancheAgentRunStepStatus = "running" | "done" | "failed" | "stopped"

export type CodevalancheAgentRunStepFileAction = "create" | "edit" | "delete" | "write"

export type CodevalancheAgentRunStepOutput = {
  lines: string[]
  omittedLineCount: number
  /** Where the omitted lines were: before the shown ones (a tail) or after them (a head). */
  omitted: "before" | "after"
}

export type CodevalancheAgentRunStep = {
  id: string
  kind: CodevalancheAgentRunStepKind
  fileAction: CodevalancheAgentRunStepFileAction | null
  /** The command, the project-relative path(s), the URL or the query. Empty when there is none. */
  label: string
  /** The tool's own name, for a tool row. */
  toolName: string | null
  status: CodevalancheAgentRunStepStatus
  startedAt: string | null
  durationMs: number | null
  exitCode: number | null
  output: CodevalancheAgentRunStepOutput | null
  /** The step prints environment values; its output is never shown. */
  outputHidden: boolean
  /**
   * 11 Oct 2026: the harness's own one-line description of the step, when it
   * gave one (Claude Code's Bash `description`). The row reads it; the command
   * stays the `label`, one click away in the step's detail.
   */
  description?: string
  /** 11 Oct 2026: a command the harness started in the background; `ended` once it reported the task's end. */
  background?: "running" | "ended"
  /** Lane D3: present on a `subagent` row only. */
  subagent?: CodevalancheAgentRunStepSubagent
  /**
   * 13 Oct 2026 (lane A): on a `question` row, what it asked -- each question,
   * its options -- and what the person answered, so a finished turn keeps them.
   */
  questions?: CodevalancheAgentRunStepQuestion[]
  /**
   * The harness's own automatic reviewer did not approve this step (Codex:
   * `item/autoApprovalReview/completed` naming it as `targetItemId`, with a
   * status other than `approved`). Absent when no reviewer turned it down.
   */
  review?: CodevalancheAgentRunStepReview
}

/**
 * What the harness's automatic approval reviewer said about a step it did not
 * approve, as the harness reported it. Shown, never decided, by Codevalanche.
 */
export type CodevalancheAgentRunStepReview = {
  /** Who reviewed: Codex's automatic approval reviewer ("Approve for me"). */
  reviewer: "codex_auto_review"
  /** The reviewer's own status word: `denied`, or another one that is not `approved`. */
  status: string
  /** The reviewer's own reason, redacted and bounded; null when it gave none. */
  rationale: string | null
}

/** 13 Oct 2026 (lane A): one question a `question` step asked, as the person saw it. */
export type CodevalancheAgentRunStepQuestion = {
  prompt: string
  options: string[]
  /** The options chosen and any words written; null when it was never answered. */
  answer: string[] | null
}

/** Lane D3: what a subagent row carries beside its name (the row's label). */
export type CodevalancheAgentRunStepSubagent = {
  /** Codex's agent path (`/root/src_files`); null when only the spawn named it. */
  path: string | null
  /** What it was asked to do, when the harness said. */
  task: string | null
  /** What it returned, when the harness said. */
  result: string | null
}

/**
 * Lane D3: something the turn said between its steps. `message`: the agent's
 * own words; `steer`: a message the person sent into the running turn (its text
 * is empty when the harness did not echo it back); `warning`: a warning the
 * harness itself reported (Codex's `guardianWarning`), in its own words;
 * `compaction` (F5): a context compaction the harness reported, its text a
 * `formatCodevalancheNativeCompactionNote` note.
 */
export type CodevalancheAgentRunNarration = {
  id: string
  kind: "message" | "steer" | "warning" | "compaction"
  text: string
  /** The first step that started after it; null when no step followed it. */
  beforeStepId: string | null
  /**
   * A steer only: the id the Studio gave the message it sent (the delivery
   * record's, or the `clientId` Codex echoed), when the run named it. The
   * conversation recorded that message as its own turn under the same id
   * (`desktop-run-steer:<runId>:<messageId>`): one message, one identity.
   */
  messageId?: string
  /**
   * A `warning` only (UPF 1.5, review E1-BUDGET F9): the run's own step or
   * token limit, warned or reached. The conversation says it in the person's
   * language from these fields; `text` keeps the kernel's English words.
   */
  runLimit?: CodevalancheAgentRunLimitNote
  /**
   * A `warning` only (1.1.90.3): a notice the run carried as a code, said in
   * the person's language (`describeCodevalancheAgentRunWarning`).
   */
  notice?: CodevalancheAgentRunNotice
}

/** The notices a run may carry as a code (`steps::run_notice::RUN_NOTICES` in Rust). */
const CODEVALANCHE_AGENT_RUN_NOTICES = ["connectors_unavailable"] as const
export type CodevalancheAgentRunNotice = typeof CODEVALANCHE_AGENT_RUN_NOTICES[number]
export function readCodevalancheAgentRunNotice(value: unknown): CodevalancheAgentRunNotice | null {
  return (CODEVALANCHE_AGENT_RUN_NOTICES as readonly unknown[]).includes(value) ? value as CodevalancheAgentRunNotice : null
}

export type CodevalancheAgentRunStepsSnapshot = {
  format: typeof CODEVALANCHE_AGENT_RUN_STEPS_FORMAT
  runId: string | null
  steps: CodevalancheAgentRunStep[]
  /** Every step the run took, including the omitted ones. */
  totalStepCount: number
  /** Oldest steps not carried, because of `CODEVALANCHE_AGENT_RUN_STEP_LIMITS.steps`. */
  omittedStepCount: number
  /** The run has ended; nothing is running any more. */
  settled: boolean
  /**
   * Lane D3: the turn's narration, in order. Never the final answer of a turn
   * that finished (the answer entry shows it).
   */
  narration: CodevalancheAgentRunNarration[]
  /** Lane D3: oldest narration items not carried, because of the narration bounds. */
  omittedNarrationCount: number
  /**
   * 13 Oct 2026 (lane A): where the words the answer entry shows sat between
   * the steps, one mark per agent message the answer holds, in order. Absent
   * when the answer holds none (a running turn, a snapshot from before it).
   */
  answerMarks?: CodevalancheAgentRunAnswerMark[]
}

/**
 * 13 Oct 2026 (lane A, "like the Codex app"): ONE MESSAGE OF THE ANSWER, AS A
 * PLACE IN THE TURN. A finished turn's answer entry holds every message the
 * agent wrote (F1/B4), so its steps can only sit between those words if the
 * reader knows where each message starts and ends in the answer. A mark
 * carries the message's first and last words (redacted like any narration,
 * `CODEVALANCHE_AGENT_RUN_ANSWER_MARK_CHARS` each) and where it happened: the
 * first step after it, and the last narration item shown before it. Never the
 * whole message: the answer entry already has it.
 */
export type CodevalancheAgentRunAnswerMark = {
  head: string
  tail: string
  beforeStepId: string | null
  afterNarrationId: string | null
}

export const CODEVALANCHE_AGENT_RUN_ANSWER_MARK_CHARS = 80

/** The marks of the messages `isAnswer` names, in the order the turn wrote them. */
export function buildCodevalancheAgentRunAnswerMarks<T extends Pick<CodevalancheAgentRunNarration, "id" | "kind" | "text" | "beforeStepId">>(input: {
  narration: readonly T[]
  isAnswer: (item: T) => boolean
  /** The redaction every narration item passes, applied to the whole message before it is cut. */
  present: (text: string) => string
}): CodevalancheAgentRunAnswerMark[] {
  const marks: CodevalancheAgentRunAnswerMark[] = []
  let afterNarrationId: string | null = null
  for (const item of input.narration) {
    if (!input.isAnswer(item)) {
      if (item.kind === "steer" || item.text) afterNarrationId = item.id
      continue
    }
    if (item.kind !== "message") continue
    // By code point, so a cut never splits a character in two.
    const characters = Array.from(input.present(item.text))
    if (characters.length === 0) continue
    marks.push({
      head: characters.slice(0, CODEVALANCHE_AGENT_RUN_ANSWER_MARK_CHARS).join(""),
      tail: characters.slice(-CODEVALANCHE_AGENT_RUN_ANSWER_MARK_CHARS).join(""),
      beforeStepId: item.beforeStepId,
      afterNarrationId,
    })
  }
  return marks
}

export type CodevalancheAgentRunStepFold = {
  /** Folds one event. True when a row changed. Events at or below the last seq are ignored. */
  accept(event: CodevalancheAgentEvent | import("./codevalancheChatEvent.ts").CodevalancheChatEvent): boolean
  /** The rows now, memoized: the same object until an event changes something. */
  snapshot(): CodevalancheAgentRunStepsSnapshot
  /**
   * P09 P7: the engine's state of the run now. The turn closes, stops at an
   * interruption and reopens from it alone, never from lifecycle events.
   * True when the fold changed.
   */
  acceptRunState(state: Pick<import("./codevalancheAgentPlatformKernel.ts").CodevalancheAgentRunState, "status" | "finishedAt">): boolean
  readonly runId: string | null
  readonly stepCount: number
  readonly settled: boolean
  /** Bumped on every change. */
  readonly version: number
}
