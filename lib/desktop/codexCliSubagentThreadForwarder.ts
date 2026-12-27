import {
  classifyCodevalancheCodexSubagentThread,
  projectCodevalancheCodexSubagentThreadEvent,
  type CodevalancheCodexSubagentThreadEvent,
} from "../agent/codevalancheAgentCodexSubagentThreadEvents.ts"
import { isRecord } from "../isRecord.ts"

/**
 * Which of the connection's other threads are the run's subagents (owner,
 * 11 Oct 2026). A thread is one when the parent's `collabAgentToolCall` names
 * it in `receiverThreadIds` or a `subAgentActivity` in `agentThreadId`, or when its own `thread/started` says the parent
 * spawned it; Codex's own helper threads (a review, a compaction) never are.
 * What a thread sends before either is known waits, bounded, and is dropped if
 * the thread turns out not to be an agent. Its kept notifications go to `emit`
 * only: the caller has already kept them away from the parent turn.
 */
const CODEX_SUBAGENT_THREAD_FORWARD_LIMITS = Object.freeze({
  /** Threads whose first notifications may wait to be known. */
  waitingThreads: 16,
  /** Notifications one such thread may hold. */
  waitingEvents: 64,
  /** Threads remembered as agents or as Codex's own. */
  threads: 256,
})

export function createCodexSubagentThreadForwarder(input: {
  emit: (event: CodevalancheCodexSubagentThreadEvent) => void
}) {
  const limits = CODEX_SUBAGENT_THREAD_FORWARD_LIMITS
  const agents = new Set<string>()
  const helpers = new Set<string>()
  const waiting = new Map<string, CodevalancheCodexSubagentThreadEvent[]>()

  function remember(set: Set<string>, threadId: string) {
    set.add(threadId)
    if (set.size > limits.threads) set.delete(set.values().next().value!)
  }

  function learnAgent(threadId: string) {
    if (!threadId || agents.has(threadId) || helpers.has(threadId)) return
    remember(agents, threadId)
    const held = waiting.get(threadId)
    waiting.delete(threadId)
    for (const event of held ?? []) send(event)
  }

  function send(event: CodevalancheCodexSubagentThreadEvent) {
    input.emit(event)
    // An agent's own spawn names ITS agents.
    observeItem(event.item)
  }

  function observeItem(item: unknown) {
    if (!isRecord(item)) return
    // The newer agent tools name the agent here, and only here: they send no `thread/started` for it.
    if (normalizeKey(item.type) === "subagentactivity" && typeof item.agentThreadId === "string"
      && !(typeof item.agentPath === "string" && /^\/*root\/*$/u.test(item.agentPath.trim()))) learnAgent(item.agentThreadId.trim())
    if (normalizeKey(item.type) !== "collabagenttoolcall" || !Array.isArray(item.receiverThreadIds)) return
    for (const threadId of item.receiverThreadIds) if (typeof threadId === "string") learnAgent(threadId.trim())
  }

  function hold(event: CodevalancheCodexSubagentThreadEvent) {
    let held = waiting.get(event.threadId)
    if (!held) {
      if (waiting.size >= limits.waitingThreads) waiting.delete(waiting.keys().next().value!)
      held = []
      waiting.set(event.threadId, held)
    }
    if (held.length < limits.waitingEvents) held.push(event)
  }

  return {
    isAgent: (threadId: string) => agents.has(threadId),
    /** A root-thread notification: its spawn calls name the agents. */
    observeRoot(method: string, params: unknown) {
      if ((method === "item/started" || method === "item/completed") && isRecord(params)) observeItem(params.item)
    },
    /** A notification of another thread on the same connection. */
    forward(method: string, params: unknown, threadId: string) {
      if (!threadId || helpers.has(threadId)) return
      if (method === "thread/started") {
        const kind = classifyCodevalancheCodexSubagentThread(isRecord(params) ? params.thread : null)
        if (kind === "internal" && !agents.has(threadId)) {
          remember(helpers, threadId)
          waiting.delete(threadId)
          return
        }
        if (kind === "spawned") learnAgent(threadId)
      }
      const event = projectCodevalancheCodexSubagentThreadEvent(method, params, threadId)
      if (!event) return
      if (agents.has(threadId)) send(event)
      else hold(event)
    },
  }
}

function normalizeKey(value: unknown): string {
  return typeof value === "string" ? value.replace(/[^a-z]/giu, "").toLowerCase() : ""
}

