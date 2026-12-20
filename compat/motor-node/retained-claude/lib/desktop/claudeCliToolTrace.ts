/**
 * Speed part E (owner register, Runda 8): per-tool durations were not on
 * record. The turn's own tool calls are traced as Claude Code completes them
 * (the whole `assistant` frame, when the CLI is about to run the tool) and
 * their results as they come back (the `user` frame carrying `tool_result`),
 * so the two run-trace lines bracket each tool's run, permission wait
 * included. Names, ids and verdicts only, never inputs or output text.
 *
 * #166: a result now carries its call's `toolUseId` and tool name, so parallel
 * tools (Bash + Read, two Agents) pair with their own calls. A subagent's
 * result (Agent/Task) also carries how many tool calls the subagent made
 * before it answered and the last one's name: a stuck subagent no longer looks
 * like one silent 68 s tool. The subagent's own calls are counted, not traced.
 */
export type ClaudeCliToolTrace = (step: "tool.call_seen" | "tool.result_seen", details: Record<string, string | number | boolean>) => void

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value))

/** Calls still open, and subagent tallies, per turn: the collector hands each turn its own trace callback. */
type TurnToolState = {
  calls: Map<string, string>
  subagents: Map<string, { calls: number; lastTool: string }>
}
const turns = new WeakMap<ClaudeCliToolTrace, TurnToolState>()
const MAX_OPEN = 512

/**
 * Called for every frame the collector accepted: top-level frames (`parentToolUseId`
 * null, after the stream identity check) are traced; a subagent's frames (its
 * Agent/Task call's id, after the child-session check) are only counted.
 */
export function traceClaudeCliToolFrames(event: Record<string, unknown>, parentToolUseId: string | null, trace: ClaudeCliToolTrace): void {
  const type = event.type
  if (type !== "assistant" && type !== "user") return
  const content = isRecord(event.message) && Array.isArray(event.message.content) ? event.message.content : null
  if (!content) return
  let state = turns.get(trace)
  if (!state) turns.set(trace, state = { calls: new Map(), subagents: new Map() })
  for (const block of content) {
    if (!isRecord(block)) continue
    if (parentToolUseId !== null) {
      if (type !== "assistant" || block.type !== "tool_use") continue
      const tally = state.subagents.get(parentToolUseId) ?? { calls: 0, lastTool: "" }
      tally.calls += 1
      tally.lastTool = toolName(block.name)
      remember(state.subagents, parentToolUseId, tally)
    } else if (type === "assistant" && block.type === "tool_use") {
      const tool = toolName(block.name)
      const toolUseId = readToolUseId(block.id)
      if (toolUseId) remember(state.calls, toolUseId, tool)
      trace("tool.call_seen", toolUseId ? { tool, toolUseId } : { tool })
    } else if (type === "user" && block.type === "tool_result") {
      const toolUseId = readToolUseId(block.tool_use_id)
      const tool = (toolUseId && state.calls.get(toolUseId)) || "unknown"
      const details: Record<string, string | number | boolean> = toolUseId
        ? { tool, toolUseId, isError: block.is_error === true }
        : { tool, isError: block.is_error === true }
      if (toolUseId && /^(?:agent|task)$/iu.test(tool)) {
        const tally = state.subagents.get(toolUseId)
        details.subagentToolCalls = tally?.calls ?? 0
        if (tally?.lastTool) details.subagentLastTool = tally.lastTool
        state.subagents.delete(toolUseId)
      }
      if (toolUseId) state.calls.delete(toolUseId)
      trace("tool.result_seen", details)
    }
  }
}

function toolName(value: unknown): string {
  return typeof value === "string" ? value.slice(0, 80) : "unknown"
}

/** Claude's `toolu_…` ids; anything else (too long, control characters) is left out rather than traced. */
function readToolUseId(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 200
    // eslint-disable-next-line no-control-regex -- ids must not carry control characters; the range is the check
    && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value) ? value : null
}

/** Bounded: a turn that never answers its calls cannot grow this past MAX_OPEN entries. */
function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > MAX_OPEN) map.delete(map.keys().next().value!)
}
