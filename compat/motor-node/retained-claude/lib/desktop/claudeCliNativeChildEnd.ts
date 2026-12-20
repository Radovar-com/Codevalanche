/**
 * How a Claude Code subagent ENDS, read from the CLI's own frames (defect 10,
 * owner, 9 Oct 2026: "Attachment chip bugs 4 and 6" was cut off half-way and
 * the Subagents panel said "Done").
 *
 * Claude Code runs subagents in the background by default. The Agent/Task
 * tool_result of a background launch is only the launch receipt — the user
 * frame's `tool_use_result.status` is "async_launched" — and the child's real
 * end is a root-level `system/task_notification` carrying the same
 * `tool_use_id` and a `status` of completed | failed | stopped (the installed
 * CLI's schema). Reading the receipt as the result is what showed a subagent
 * as finished the moment it started.
 */
import type { CodevalancheAgentChildActivityStatus } from "../../../../../lib/agent/codevalancheAgentChildActivityEnvelope.ts"
import { isRecord } from "../../../../../lib/isRecord.ts"

function readBoundedId(value: unknown): string | null {
  if (typeof value !== "string") return null
  const normalized = value.trim()
  return normalized && normalized.length <= 200 ? normalized : null
}

/** Agent/Task calls the model asked to run in the background (`run_in_background: true`). */
export function readClaudeNativeBackgroundChildIds(content: unknown): Set<string> {
  const ids = new Set<string>()
  if (!Array.isArray(content)) return ids
  for (const block of content) {
    if (!isRecord(block) || block.type !== "tool_use" || !isRecord(block.input)) continue
    const toolName = typeof block.name === "string" ? block.name.trim().toLowerCase() : ""
    if (toolName !== "task" && toolName !== "agent") continue
    const childId = readBoundedId(block.id)
    if (childId && block.input.run_in_background === true) ids.add(childId)
  }
  return ids
}

/**
 * True when a user frame answering exactly one tool is a background launch
 * receipt. `tool_use_result` describes the ONE tool the frame answers, so with
 * several tool_results in one frame it cannot be attributed and says nothing.
 */
export function isClaudeAsyncLaunchReceipt(event: Record<string, unknown>, toolResultCount: number): boolean {
  return toolResultCount === 1 && isRecord(event.tool_use_result) && event.tool_use_result.status === "async_launched"
}

/** The child a `system/task_notification` ends, in the envelope's words; null for anything else. */
export function readClaudeTaskNotificationChildEnd(
  event: Record<string, unknown>,
): { childId: string; status: CodevalancheAgentChildActivityStatus } | null {
  if (event.type !== "system" || event.subtype !== "task_notification") return null
  const childId = readBoundedId(event.tool_use_id)
  const status = event.status === "stopped"
    ? "stopped"
    : event.status === "failed" ? "failed" : event.status === "completed" ? "finished" : null
  return childId && status ? { childId, status } : null
}
