/**
 * A CODEX SUBAGENT'S OWN THREAD, KEPT FOR ITS TRANSCRIPT (owner, 11 Oct 2026).
 *
 * One Codex app-server connection also streams the threads its subagents run
 * in: every v2 notification names its `threadId` (`item/started`,
 * `item/completed`, `turn/started`, `turn/completed`,
 * `thread/tokenUsage/updated`), a spawned thread announces itself on
 * `thread/started` (`Thread.parentThreadId`, `source: {subAgent:
 * {thread_spawn: {...}}}`, `agentNickname`, `agentRole`), and the parent's
 * `collabAgentToolCall` names it in `receiverThreadIds` (protocol generated
 * by `codex app-server generate-ts`; token usage is per thread in the pinned
 * 0.156.1 contract, `tests/_fixtures/codex-wire-0.156.1/`).
 *
 * Until now the run dropped all of it (`codexCliRunNotificationOwner.ts`), so a
 * Codex agent's detail was its task and its answer. Now the few notifications
 * a transcript needs are kept, as their OWN evidence line
 * (`codevalanche.codex_subagent_thread_event.v1`), never as a root semantic
 * line: no reader of the parent turn (its answer, its steps, its usage, its
 * end) recognises it, so a subagent can never complete, interrupt or append to
 * the parent turn. Deltas stay out: a subagent's items arrive whole.
 *
 * Pure: shapes and bounds one notification, and reads one line back.
 */

const CODEVALANCHE_CODEX_SUBAGENT_THREAD_EVENT_FORMAT = "codevalanche.codex_subagent_thread_event.v1" as const

const LINE_PREFIX = `{"format":"${CODEVALANCHE_CODEX_SUBAGENT_THREAD_EVENT_FORMAT}"`

type CodevalancheCodexSubagentThreadMethod =
  | "thread/started"
  | "turn/started"
  | "turn/completed"
  | "item/started"
  | "item/completed"
  | "thread/tokenUsage/updated"

type CodevalancheCodexSubagentThreadEvent = {
  threadId: string
  method: CodevalancheCodexSubagentThreadMethod
  turnId?: string | null
  /** item/*: the item as Codex sent it, its long texts bounded. */
  item?: Record<string, unknown>
  startedAtMs?: number | null
  completedAtMs?: number | null
  /** turn/*: what a transcript reads of the turn. */
  turn?: { id: string | null; status: string | null; durationMs: number | null }
  /** turn/completed: why a failed turn failed. */
  error?: { message: string } | null
  /** thread/started: who the agent is. */
  thread?: { parentThreadId: string | null; agentNickname: string | null; agentRole: string | null }
  /** thread/tokenUsage/updated: the thread's own running total, as Codex counts it. */
  tokenUsage?: { total: { totalTokens: number } }
}

/** The journal line: the format first, so a reader knows it from its first bytes. */
export function encodeCodevalancheCodexSubagentThreadEvent(event: Record<string, unknown>): string {
  const { format: _format, ...rest } = event
  return JSON.stringify({ format: CODEVALANCHE_CODEX_SUBAGENT_THREAD_EVENT_FORMAT, ...rest })
}

export function isCodevalancheCodexSubagentThreadEventLine(content: string): boolean {
  return content.startsWith(LINE_PREFIX)
}

const METHODS: readonly CodevalancheCodexSubagentThreadMethod[] = [
  "thread/started", "turn/started", "turn/completed", "item/started", "item/completed", "thread/tokenUsage/updated",
]

/** One journal line back; null for anything else. */
export function readCodevalancheCodexSubagentThreadEvent(content: string): CodevalancheCodexSubagentThreadEvent | null {
  if (!isCodevalancheCodexSubagentThreadEventLine(content)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const threadId = readString(parsed.threadId)
  const method = METHODS.find((name) => name === readString(parsed.method))
  if (!threadId || threadId.length > 200 || !method) return null
  const { turn, thread, error, tokenUsage } = parsed
  const totalTokens = readNumber(isRecord(tokenUsage) && isRecord(tokenUsage.total) ? tokenUsage.total.totalTokens : null)
  return {
    threadId, method,
    turnId: readString(parsed.turnId) || null,
    ...(isRecord(parsed.item) ? { item: parsed.item } : {}),
    startedAtMs: readNumber(parsed.startedAtMs),
    completedAtMs: readNumber(parsed.completedAtMs),
    ...(isRecord(turn) ? { turn: { id: readString(turn.id) || null, status: readString(turn.status) || null, durationMs: readNumber(turn.durationMs) } } : {}),
    ...(isRecord(error) && typeof error.message === "string" ? { error: { message: error.message } } : {}),
    ...(isRecord(thread) ? { thread: {
      parentThreadId: readString(thread.parentThreadId) || null,
      agentNickname: readString(thread.agentNickname) || null,
      agentRole: readString(thread.agentRole) || null,
    } } : {}),
    ...(totalTokens !== null ? { tokenUsage: { total: { totalTokens } } } : {}),
  }
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
