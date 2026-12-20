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

export const CODEVALANCHE_CODEX_SUBAGENT_THREAD_EVENT_FORMAT = "codevalanche.codex_subagent_thread_event.v1" as const

/** The provider-internal method the notification owner hands the output batch. Never a Codex method. */
export const CODEVALANCHE_CODEX_SUBAGENT_THREAD_EVENT_METHOD = "codevalanche/subagentThreadEvent" as const

const LINE_PREFIX = `{"format":"${CODEVALANCHE_CODEX_SUBAGENT_THREAD_EVENT_FORMAT}"`

type CodevalancheCodexSubagentThreadMethod =
  | "thread/started"
  | "turn/started"
  | "turn/completed"
  | "item/started"
  | "item/completed"
  | "thread/tokenUsage/updated"

export type CodevalancheCodexSubagentThreadEvent = {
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

const CODEVALANCHE_CODEX_SUBAGENT_THREAD_EVENT_LIMITS = Object.freeze({
  /** A command's output: its head and its tail, enough for any step's view of it. */
  outputHeadChars: 20_000,
  outputTailChars: 20_000,
  textChars: 32_000,
  arrayItems: 200,
  depth: 6,
})

/** How a `thread/started` thread came to be: an agent the parent spawned, Codex's own helper (review, compaction), or not said. */
export function classifyCodevalancheCodexSubagentThread(thread: unknown): "spawned" | "internal" | "unknown" {
  if (!isRecord(thread)) return "unknown"
  const source = isRecord(thread.source) ? thread.source : null
  const subAgent = source && "subAgent" in source ? source.subAgent : source && "subagent" in source ? source.subagent : undefined
  if (subAgent !== undefined) return isRecord(subAgent) && isRecord(subAgent.thread_spawn) ? "spawned" : "internal"
  if (source || typeof thread.source === "string") return "internal"
  return readString(thread.parentThreadId) ? "spawned" : "unknown"
}

/** One subagent-thread notification, shaped for the journal; null for what a transcript does not read. */
export function projectCodevalancheCodexSubagentThreadEvent(
  method: string,
  params: unknown,
  threadId: string,
): CodevalancheCodexSubagentThreadEvent | null {
  const value = isRecord(params) ? params : {}
  if (!threadId) return null
  if (method === "item/started" || method === "item/completed") {
    if (!isRecord(value.item)) return null
    const item = boundValue(value.item, 0, null) as Record<string, unknown>
    // #200: a picture the agent generated stays whole here (cut base64 is no
    // picture at all); the output batch keeps it once and journals its reference.
    if (readString(value.item.type).replace(/[_-]/gu, "").toLowerCase() === "imagegeneration" && typeof value.item.result === "string") item.result = value.item.result
    return {
      threadId, method,
      turnId: readString(value.turnId) || null,
      item,
      ...(method === "item/started" ? { startedAtMs: readNumber(value.startedAtMs) } : { completedAtMs: readNumber(value.completedAtMs) }),
    }
  }
  if (method === "turn/started" || method === "turn/completed") {
    const turn = isRecord(value.turn) ? value.turn : {}
    const error = isRecord(turn.error) ? readString(turn.error.message) : ""
    return {
      threadId, method,
      turn: { id: readString(turn.id) || null, status: readString(turn.status) || null, durationMs: readNumber(turn.durationMs) },
      ...(method === "turn/completed" ? { error: error ? { message: error.slice(0, CODEVALANCHE_CODEX_SUBAGENT_THREAD_EVENT_LIMITS.textChars) } : null } : {}),
    }
  }
  if (method === "thread/started") {
    const thread = isRecord(value.thread) ? value.thread : {}
    const source = isRecord(thread.source) && isRecord(thread.source.subAgent) ? thread.source.subAgent : null
    const spawn = source && isRecord(source.thread_spawn) ? source.thread_spawn : {}
    return {
      threadId, method,
      thread: {
        parentThreadId: readString(thread.parentThreadId) || readString(spawn.parent_thread_id) || null,
        agentNickname: readString(thread.agentNickname) || readString(spawn.agent_nickname) || null,
        agentRole: readString(thread.agentRole) || readString(spawn.agent_role) || null,
      },
    }
  }
  if (method === "thread/tokenUsage/updated") {
    const usage = isRecord(value.tokenUsage) ? value.tokenUsage : null
    const totalTokens = readNumber(isRecord(usage?.total) ? usage.total.totalTokens : null)
    if (totalTokens === null) return null
    return { threadId, method, turnId: readString(value.turnId) || null, tokenUsage: { total: { totalTokens } } }
  }
  return null
}

/** The journal line: the format first, so a reader knows it from its first bytes. */
export function encodeCodevalancheCodexSubagentThreadEvent(event: Record<string, unknown>): string {
  const { format: _format, ...rest } = event
  return JSON.stringify({ format: CODEVALANCHE_CODEX_SUBAGENT_THREAD_EVENT_FORMAT, ...rest })
}

export function isCodevalancheCodexSubagentThreadEventLine(content: string): boolean {
  return content.startsWith(LINE_PREFIX)
}

const METHODS: ReadonlySet<string> = new Set<CodevalancheCodexSubagentThreadMethod>([
  "thread/started", "turn/started", "turn/completed", "item/started", "item/completed", "thread/tokenUsage/updated",
])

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
  const method = readString(parsed.method)
  if (!threadId || threadId.length > 200 || !METHODS.has(method)) return null
  return { ...(parsed as unknown as CodevalancheCodexSubagentThreadEvent), threadId, method: method as CodevalancheCodexSubagentThreadMethod }
}

/** A bounded copy: long strings cut (a command's output keeps its head and tail), long arrays and deep nesting trimmed. */
function boundValue(value: unknown, depth: number, key: string | null): unknown {
  const limits = CODEVALANCHE_CODEX_SUBAGENT_THREAD_EVENT_LIMITS
  if (typeof value === "string") {
    if (key === "aggregatedOutput" && value.length > limits.outputHeadChars + limits.outputTailChars) {
      return `${value.slice(0, limits.outputHeadChars)}\n…\n${value.slice(-limits.outputTailChars)}`
    }
    return value.length > limits.textChars ? `${value.slice(0, limits.textChars)}…` : value
  }
  if (depth >= limits.depth) return Array.isArray(value) || isRecord(value) ? null : value
  if (Array.isArray(value)) return value.slice(0, limits.arrayItems).map((entry) => boundValue(entry, depth + 1, null))
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, boundValue(entry, depth + 1, name)]))
  return value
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
