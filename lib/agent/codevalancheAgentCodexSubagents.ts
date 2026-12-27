/**
 * CODEX SUBAGENTS, READ ONCE (lot D, lane D3, Q76, 25 Sep 2026).
 *
 * Measured on the installed 0.2.7820: a Codex turn that delegated to subagents
 * journaled `subAgentActivity` items (each subagent's name, as its agent path
 * `/root/src_files`, started / completed) and `collabAgentToolCall` items (the
 * root agent's `wait` on them), and the conversation showed three bare "wait"
 * rows. Codex itself shows one row per subagent, with its state.
 *
 * WHAT THE WIRE CARRIES (Codex app-server protocol, `codex app-server
 * generate-ts` on the bundled 0.156.1):
 *   - `subAgentActivity {id, kind: started|interacted|interrupted|completed,
 *     agentThreadId, agentPath}` -- each one arrives twice, as `item/started`
 *     and again as `item/completed`. The trailing segment of the path is the
 *     only name Codex gives a subagent; `/root` alone is the parent turn itself.
 *   - `collabAgentToolCall {id, tool: spawnAgent|sendInput|resumeAgent|wait|
 *     closeAgent|sendMessage|followupTask|interruptAgent|listAgents, status,
 *     senderThreadId, receiverThreadIds, prompt, model, reasoningEffort,
 *     agentsStates: {threadId: {status, message}}}` -- a spawn names the new
 *     subagent's thread in `receiverThreadIds` and carries its task in `prompt`;
 *     `agentsStates` is the last known state of the subagents the call touched
 *     (`message`: what a finished one returned).
 * The subagents' own threads never reach the run: the Codex provider keeps the
 * root thread only (`codexCliExternalAgentProvider.ts`, handleNotification).
 *
 * ONE READER, TWO SURFACES. The turn's steps (`codevalancheAgentRunSteps.ts`,
 * one row per subagent, the waits folded into them) and the Subagents panel and
 * transcript row (`codevalancheAgentStudioProjection.ts`, as
 * `codevalanche.child_activity.v1` activities) read the same fold, so the two
 * can never disagree about who ran and how it ended.
 *
 * Pure: no clock of its own (the caller passes each event's time), no I/O.
 */

type CodevalancheCodexSubagentStatus = "running" | "done" | "failed" | "stopped"

export type CodevalancheCodexSubagent = {
  /** The subagent's own Codex thread: its identity. */
  readonly threadId: string
  /** The trailing segment of its agent path (`/root/src_files` -> `src_files`). */
  readonly name: string | null
  readonly path: string | null
  /** What it was asked to do, when the spawn carried the prompt. */
  readonly task: string | null
  readonly model: string | null
  readonly status: CodevalancheCodexSubagentStatus
  /** What it returned: Codex's last known message for a finished or failed subagent. */
  readonly result: string | null
  /** When the run first heard of it, on the journal's clock. */
  readonly firstSeenAtMs: number | null
  readonly updatedAtMs: number | null
  /** When it stopped running; null while it runs. */
  readonly endedAtMs: number | null
  /** How many tasks it was given after its first: `task`, `status` and `result` are the latest one's. */
  readonly laterTasks: number
}

export type CodevalancheCodexSubagentFold = {
  /**
   * One Codex item from the run's journal. Returns the threads whose subagent
   * changed; empty when the item is not a subagent item or changed nothing.
   */
  accept(input: { item: Record<string, unknown>; atMs: number | null }): readonly string[]
  get(threadId: string): CodevalancheCodexSubagent | undefined
  /** Every subagent, in the order the run first heard of it. */
  list(): CodevalancheCodexSubagent[]
}

/** Bounds, so one run cannot grow the fold without limit. */
const CODEVALANCHE_CODEX_SUBAGENT_LIMITS = Object.freeze({
  subagents: 64,
  taskChars: 4_000,
  resultChars: 4_000,
})

const SUBAGENT_ACTIVITY = "subagentactivity"
const COLLAB_AGENT_TOOL_CALL = "collabagenttoolcall"
const ROOT_AGENT_SEGMENT = "root"

/** True for the two Codex item types this module reads. */
export function isCodevalancheCodexSubagentItemType(type: unknown): boolean {
  const key = normalizeKey(typeof type === "string" ? type : "")
  return key === SUBAGENT_ACTIVITY || key === COLLAB_AGENT_TOOL_CALL
}

type MutableSubagent = {
  threadId: string
  name: string | null
  path: string | null
  task: string | null
  model: string | null
  status: CodevalancheCodexSubagentStatus
  result: string | null
  firstSeenAtMs: number | null
  updatedAtMs: number | null
  endedAtMs: number | null
  laterTasks: number
  /** A plain message reached it: what follows is not a new task. */
  messaged: boolean
}

export function createCodevalancheCodexSubagentFold(): CodevalancheCodexSubagentFold {
  const limits = CODEVALANCHE_CODEX_SUBAGENT_LIMITS
  const subagents = new Map<string, MutableSubagent>()
  // A spawn's task rides on its `item/started`, and the new thread's id often
  // only on its `item/completed`: the task waits here for the id.
  const spawnTasks = new Map<string, { task: string | null; model: string | null }>()
  // Call and thread whose task began: a call arrives as started and again as completed.
  const begun = new Set<string>()

  /** The subagent of a thread, created on first sight; null past the bound. */
  function ensure(threadId: string, atMs: number | null, changed: Set<string>): MutableSubagent | null {
    const existing = subagents.get(threadId)
    if (existing) return existing
    if (subagents.size >= limits.subagents) return null
    const created: MutableSubagent = {
      threadId,
      name: null,
      path: null,
      task: null,
      model: null,
      status: "running",
      result: null,
      firstSeenAtMs: atMs,
      updatedAtMs: atMs,
      endedAtMs: null,
      laterTasks: 0,
      messaged: false,
    }
    subagents.set(threadId, created)
    changed.add(threadId)
    return created
  }

  function setStatus(
    subagent: MutableSubagent,
    status: CodevalancheCodexSubagentStatus,
    atMs: number | null,
    changed: Set<string>,
  ) {
    if (subagent.status === status) return
    subagent.status = status
    subagent.endedAtMs = status === "running" ? null : atMs ?? subagent.endedAtMs
    changed.add(subagent.threadId)
  }

  /** A new task for an agent: what an earlier one returned is not this one's result. */
  function beginTask(subagent: MutableSubagent, callId: string, task: string | null, atMs: number | null, changed: Set<string>) {
    const key = JSON.stringify([callId, subagent.threadId])
    if (callId && begun.has(key)) {
      if (subagent.task === null && task) {
        subagent.task = task
        changed.add(subagent.threadId)
      }
      return
    }
    if (callId) begun.add(key)
    subagent.task = task
    subagent.result = null
    subagent.laterTasks += 1
    subagent.messaged = false
    changed.add(subagent.threadId)
    setStatus(subagent, "running", atMs, changed)
  }

  function acceptActivity(item: Record<string, unknown>, atMs: number | null, changed: Set<string>) {
    const threadId = readString(item.agentThreadId)
    const path = readString(item.agentPath) || null
    if (!threadId || isRootAgentPath(path)) return
    const subagent = ensure(threadId, atMs, changed)
    if (!subagent) return
    if (path && subagent.path !== path) {
      subagent.path = path
      subagent.name = readAgentPathName(path)
      changed.add(threadId)
    }
    const model = readString(item.model)
    if (model && subagent.model !== model) {
      subagent.model = model
      changed.add(threadId)
    }
    const kind = normalizeKey(readString(item.kind))
    // Engaged again after it ended: the new request is not named here, and the old report is not its answer.
    if (kind === "interacted" && subagent.status !== "running" && !subagent.messaged) {
      beginTask(subagent, readString(item.id), null, atMs, changed)
    }
    const status: CodevalancheCodexSubagentStatus | null = kind === "started" || kind === "interacted"
      ? "running"
      : kind === "completed"
        ? "done"
        : kind === "interrupted"
          ? "stopped"
          : null
    if (status) setStatus(subagent, status, atMs, changed)
  }

  function acceptCollabCall(item: Record<string, unknown>, atMs: number | null, changed: Set<string>) {
    const tool = normalizeKey(readString(item.tool))
    const itemId = readString(item.id)
    const receivers = Array.isArray(item.receiverThreadIds)
      ? uniqueStrings(item.receiverThreadIds.map(readString))
      : []
    const givesTask = tool === "sendinput" || tool === "followuptask"
    if (tool === "spawnagent") {
      const pending = itemId ? spawnTasks.get(itemId) : undefined
      const task = boundText(readString(item.prompt), limits.taskChars) || pending?.task || null
      const model = readString(item.model) || pending?.model || null
      if (receivers.length === 0) {
        if (itemId) spawnTasks.set(itemId, { task, model })
      } else {
        if (itemId) spawnTasks.delete(itemId)
        for (const threadId of receivers) {
          const subagent = ensure(threadId, atMs, changed)
          if (!subagent) continue
          if (task && subagent.task !== task) {
            subagent.task = task
            changed.add(threadId)
          }
          if (model && subagent.model !== model) {
            subagent.model = model
            changed.add(threadId)
          }
        }
      }
    } else if (givesTask) {
      const task = boundText(readString(item.prompt), limits.taskChars) || null
      for (const threadId of receivers) {
        const subagent = ensure(threadId, atMs, changed)
        if (subagent) beginTask(subagent, itemId, task, atMs, changed)
      }
    } else if (tool === "sendmessage" || tool === "resumeagent") {
      for (const threadId of receivers) {
        const subagent = ensure(threadId, atMs, changed)
        if (!subagent) continue
        subagent.messaged ||= tool === "sendmessage"
        setStatus(subagent, "running", atMs, changed)
      }
    } else if (tool === "interruptagent" || tool === "closeagent") {
      for (const threadId of receivers) {
        const subagent = subagents.get(threadId)
        if (subagent?.status === "running") setStatus(subagent, "stopped", atMs, changed)
      }
    }
    // Whatever the call, the states it reports are the subagents' latest. A
    // state for a thread the run never saw spawned is still one of its
    // subagents (a wait names the ones it waited for).
    const states = isRecord(item.agentsStates) ? item.agentsStates : null
    if (!states) return
    for (const [rawThreadId, value] of Object.entries(states)) {
      const threadId = rawThreadId.trim()
      if (!threadId || !isRecord(value)) continue
      const status = readCollabAgentStatus(value.status)
      if (!status) continue
      // The call that hands a task over does not wait for it: an end it reports is the previous task's.
      if (givesTask && status !== "running" && receivers.includes(threadId)) continue
      const subagent = ensure(threadId, atMs, changed)
      if (!subagent) continue
      setStatus(subagent, status, atMs, changed)
      const message = boundText(readString(value.message), limits.resultChars)
      if (message && (status === "done" || status === "failed") && subagent.result !== message) {
        subagent.result = message
        changed.add(threadId)
      }
    }
  }

  return {
    accept({ item, atMs }) {
      const type = normalizeKey(readString(item.type))
      const changed = new Set<string>()
      if (type === SUBAGENT_ACTIVITY) acceptActivity(item, atMs, changed)
      else if (type === COLLAB_AGENT_TOOL_CALL) acceptCollabCall(item, atMs, changed)
      for (const threadId of changed) {
        const subagent = subagents.get(threadId)
        if (subagent) subagent.updatedAtMs = atMs ?? subagent.updatedAtMs
      }
      return [...changed]
    },
    get(threadId) {
      const subagent = subagents.get(threadId)
      return subagent ? { ...subagent } : undefined
    },
    list() {
      return [...subagents.values()].map((subagent) => ({ ...subagent }))
    },
  }
}

/** `/root/src_files` -> `src_files`; null for a path with no usable segment. */
export function readAgentPathName(path: string | null): string | null {
  const segments = (path ?? "").split("/").map((segment) => segment.trim()).filter(Boolean)
  return segments.at(-1) ?? null
}

/** `/root` (and `/root/`, `root`) is the parent turn itself, never one of its subagents. */
function isRootAgentPath(path: string | null): boolean {
  const segments = (path ?? "").split("/").map((segment) => segment.trim()).filter(Boolean)
  return segments.length === 1 && segments[0] === ROOT_AGENT_SEGMENT
}

function readCollabAgentStatus(value: unknown): CodevalancheCodexSubagentStatus | null {
  const status = normalizeKey(readString(value))
  if (status === "pendinginit" || status === "running") return "running"
  if (status === "completed") return "done"
  if (status === "errored") return "failed"
  if (status === "interrupted" || status === "shutdown") return "stopped"
  // `notFound` says nothing about the subagent; neither does an unknown word.
  return null
}

function boundText(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit - 1).trimEnd()}…`
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter(Boolean))]
}

function normalizeKey(value: string): string {
  return value.replace(/[_\s-]/gu, "").toLowerCase()
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
