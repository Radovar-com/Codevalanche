import { RUN_QUESTION_OPTIONS } from "./codevalancheAgentRunItemReaders.ts"
import type {
  CodevalancheAgentRunAnswerMark,
  CodevalancheAgentRunNarration,
  CodevalancheAgentRunStep,
  CodevalancheAgentRunStepFileAction,
  CodevalancheAgentRunStepKind,
  CodevalancheAgentRunStepStatus,
  CodevalancheAgentRunStepsSnapshot,
} from "./codevalancheAgentRunStepModel.ts"
import { CODEVALANCHE_AGENT_RUN_ANSWER_MARK_CHARS, CODEVALANCHE_AGENT_RUN_STEPS_FORMAT, CODEVALANCHE_AGENT_RUN_STEP_LIMITS, readCodevalancheAgentRunNotice } from "./codevalancheAgentRunStepModel.ts"
import { CODEVALANCHE_AGENT_RUN_LIMIT_BUDGET_IDS, readCodevalancheAgentRunLimitNote, type CodevalancheAgentRunLimitNote } from "./codevalancheAgentRunLimitPolicy.ts"

/** A run-limit note as it travels: the fold's own four fields, nothing else (and UPF S4's workspace scope). */
function readCodevalancheAgentRunLimitWireNote(value: unknown): CodevalancheAgentRunLimitNote | null {
  if (!isRecord(value) || (value.metric !== "steps" && value.metric !== "tokens")) return null
  const note = readCodevalancheAgentRunLimitNote({ ...value, budgetId: CODEVALANCHE_AGENT_RUN_LIMIT_BUDGET_IDS[value.metric] })
  return note && value.scope === "workspace" && note.metric === "tokens" ? { ...note, scope: "workspace" } : note
}

/**
 * THE STEPS SNAPSHOT AS IT TRAVELS (moved out of `codevalancheAgentRunSteps.ts`
 * on 11 Oct 2026 to keep the fold under its size ceiling; it is re-exported
 * there, so every caller still imports it from the fold).
 *
 * What the steps route answers is checked field by field and held to the same
 * bounds the fold keeps, so a browser never draws a row the fold could not
 * have produced. A subagent's transcript (`codevalancheAgentSubagentTranscripts.ts`)
 * carries one of these for its own steps and is read through the same parser.
 */

const STEP_KINDS: ReadonlySet<string> = new Set<CodevalancheAgentRunStepKind>([
  "command", "file_read", "file_edit", "search", "web", "browser", "computer_use", "question", "approval", "tool",
  "subagent",
])
const NARRATION_KINDS: ReadonlySet<string> = new Set<CodevalancheAgentRunNarration["kind"]>(["message", "steer", "warning", "compaction"])
const STEP_STATUSES: ReadonlySet<string> = new Set<CodevalancheAgentRunStepStatus>(["running", "done", "failed", "stopped"])
const FILE_ACTIONS: ReadonlySet<string> = new Set<CodevalancheAgentRunStepFileAction>(["create", "edit", "delete", "write"])

/**
 * A snapshot read off the steps route, checked field by field and held to the
 * same bounds the fold keeps. Null when it is not one.
 */
export function parseCodevalancheAgentRunStepsSnapshot(value: unknown): CodevalancheAgentRunStepsSnapshot | null {
  if (!isRecord(value) || value.format !== CODEVALANCHE_AGENT_RUN_STEPS_FORMAT || !Array.isArray(value.steps)) return null
  const limits = CODEVALANCHE_AGENT_RUN_STEP_LIMITS
  const steps: CodevalancheAgentRunStep[] = []
  for (const entry of value.steps.slice(-limits.steps)) {
    if (!isRecord(entry)) continue
    const id = readString(entry.id)
    const kind = readString(entry.kind)
    const status = readString(entry.status)
    if (!id || !STEP_KINDS.has(kind) || !STEP_STATUSES.has(status)) continue
    const fileAction = readString(entry.fileAction)
    const output = isRecord(entry.output) && Array.isArray(entry.output.lines)
      ? {
        lines: entry.output.lines
          .slice(0, limits.outputLines)
          // Redaction can lengthen a line a little ("sk-abc" -> "[REDACTED]").
          .map((line) => typeof line === "string" ? line.slice(0, limits.lineChars + 64) : ""),
        omittedLineCount: Math.max(0, readInteger(entry.output.omittedLineCount) ?? 0),
        omitted: entry.output.omitted === "after" ? "after" as const : "before" as const,
      }
      : null
    const description = typeof entry.description === "string" ? entry.description.slice(0, limits.labelChars) : ""
    steps.push({
      id,
      kind: kind as CodevalancheAgentRunStepKind,
      fileAction: FILE_ACTIONS.has(fileAction) ? fileAction as CodevalancheAgentRunStepFileAction : null,
      label: typeof entry.label === "string" ? entry.label.slice(0, limits.labelChars) : "",
      toolName: typeof entry.toolName === "string" ? entry.toolName.slice(0, 120) : null,
      status: status as CodevalancheAgentRunStepStatus,
      startedAt: typeof entry.startedAt === "string" ? entry.startedAt : null,
      durationMs: readFiniteNumber(entry.durationMs),
      exitCode: readInteger(entry.exitCode),
      output: output && output.lines.length > 0 && entry.outputHidden !== true ? output : null,
      outputHidden: entry.outputHidden === true,
      // 11 Oct 2026: the harness's own words for the step, and a background command's state.
      ...(description ? { description } : {}),
      ...(entry.background === "running" || entry.background === "ended" ? { background: entry.background } : {}),
      ...(kind === "subagent" && isRecord(entry.subagent)
        ? {
          subagent: {
            path: readWireText(entry.subagent.path, limits.labelChars),
            task: readWireText(entry.subagent.task, limits.subagentTextChars + 64),
            result: readWireText(entry.subagent.result, limits.subagentTextChars + 64),
          },
        }
        : {}),
      ...(kind === "question" && Array.isArray(entry.questions) ? { questions: readWireQuestions(entry.questions, limits.labelChars + 64) } : {}),
      ...(isRecord(entry.review) && entry.review.reviewer === "codex_auto_review" && readString(entry.review.status)
        ? {
          review: {
            reviewer: "codex_auto_review" as const,
            status: readString(entry.review.status).slice(0, 64),
            rationale: readWireText(entry.review.rationale, limits.reviewRationaleChars + 64),
          },
        }
        : {}),
    })
  }
  const omittedStepCount = Math.max(0, readInteger(value.omittedStepCount) ?? 0)
  // Lane D3: the narration, held to the fold's bounds. A snapshot from before
  // it existed simply has none.
  const narration: CodevalancheAgentRunNarration[] = []
  let narrationChars = 0
  const rawNarration = Array.isArray(value.narration) ? value.narration.slice(-limits.narrationItems) : []
  for (const entry of rawNarration) {
    if (!isRecord(entry)) continue
    const id = readString(entry.id)
    const kind = readString(entry.kind)
    if (!id || !NARRATION_KINDS.has(kind) || typeof entry.text !== "string") continue
    const text = entry.text.slice(0, limits.narrationChars + 64)
    if (narrationChars + text.length > limits.snapshotNarrationChars + 64 * limits.narrationItems) break
    narrationChars += text.length
    const runLimit = kind === "warning" ? readCodevalancheAgentRunLimitWireNote(entry.runLimit) : null
    const notice = kind === "warning" ? readCodevalancheAgentRunNotice(entry.notice) : null
    narration.push({
      id,
      kind: kind as CodevalancheAgentRunNarration["kind"],
      text,
      beforeStepId: typeof entry.beforeStepId === "string" && entry.beforeStepId ? entry.beforeStepId : null,
      // A steer's message id, as the conversation recorded it (bounded like the transcript's own ids).
      ...(kind === "steer" && typeof entry.messageId === "string" && entry.messageId && entry.messageId.length <= 400 ? { messageId: entry.messageId } : {}),
      // UPF 1.5 (review F9): a run-limit warning's fields, so it is said in the person's language.
      ...(runLimit ? { runLimit } : {}),
      // 1.1.90.3: a notice the run carried as a code, said in the person's language.
      ...(notice ? { notice } : {}),
    })
  }
  // 13 Oct 2026 (lane A): where the answer's messages sat, bounded like the narration.
  const answerMarks: CodevalancheAgentRunAnswerMark[] = []
  const rawMarks = Array.isArray(value.answerMarks) ? value.answerMarks.slice(-limits.narrationItems) : []
  for (const entry of rawMarks) {
    if (!isRecord(entry) || typeof entry.head !== "string" || typeof entry.tail !== "string" || !entry.head.trim()) continue
    answerMarks.push({
      // Redaction can lengthen a cut a little, as it does a line.
      head: entry.head.slice(0, CODEVALANCHE_AGENT_RUN_ANSWER_MARK_CHARS * 2 + 64),
      tail: entry.tail.slice(0, CODEVALANCHE_AGENT_RUN_ANSWER_MARK_CHARS * 2 + 64),
      beforeStepId: typeof entry.beforeStepId === "string" && entry.beforeStepId ? entry.beforeStepId : null,
      afterNarrationId: typeof entry.afterNarrationId === "string" && entry.afterNarrationId ? entry.afterNarrationId : null,
    })
  }
  return {
    format: CODEVALANCHE_AGENT_RUN_STEPS_FORMAT,
    runId: typeof value.runId === "string" ? value.runId : null,
    steps,
    totalStepCount: Math.max(steps.length + omittedStepCount, readInteger(value.totalStepCount) ?? 0),
    omittedStepCount,
    settled: value.settled === true,
    narration,
    omittedNarrationCount: Math.max(0, readInteger(value.omittedNarrationCount) ?? 0),
    ...(answerMarks.length > 0 ? { answerMarks } : {}),
  }
}

/** 13 Oct 2026 (lane A): a question row's questions, options and answer, held to the reader's bounds. */
function readWireQuestions(value: unknown[], limit: number): NonNullable<CodevalancheAgentRunStep["questions"]> {
  const texts = (items: unknown, max: number) => (Array.isArray(items) ? items : []).slice(0, max)
    .filter((item): item is string => typeof item === "string" && item.length > 0).map((item) => item.slice(0, limit))
  return value.slice(0, 4).filter(isRecord).map((question) => ({
    prompt: typeof question.prompt === "string" ? question.prompt.slice(0, limit) : "",
    options: texts(question.options, RUN_QUESTION_OPTIONS.value),
    // The fold emits one label per selected option followed by at most one free-text answer.
    answer: Array.isArray(question.answer) ? texts(question.answer, RUN_QUESTION_OPTIONS.value + 1) : null,
  }))
}

function readWireText(value: unknown, limit: number): string | null {
  return typeof value === "string" && value ? value.slice(0, limit) : null
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function readInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
