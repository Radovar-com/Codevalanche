import { randomUUID } from "node:crypto"

/**
 * Owner, 11 Oct 2026: THE PERSON’S STOP ENDS THE MAIN TURN AND SPARES THE
 * BACKGROUND AGENTS, as Claude desktop does it. (Stopping ONE agent from the
 * Subagents panel went with that panel, owner 12 Oct 2026; the `stop_task`
 * frame below is kept as measured evidence of what the affordance declares.)
 *
 * FRAMES — measured live on claude.exe 2.1.296 (haiku, an empty scratch
 * folder, 11 Oct 2026; also in the 2.1.287 and 2.1.295 binaries' text):
 *   - `{type:"control_request", request_id, request:{subtype:"stop_task",
 *     task_id}}` with the id of the task's `system/task_started` frame (not the
 *     Agent tool_use id). Answered `{type:"control_response", response:
 *     {subtype:"success", request_id, response:{}}}` after the CLI wrote
 *     `task_updated {status:"killed"}` and `task_notification {status:
 *     "stopped"}`. A foreground agent's parent turn received its Agent tool
 *     result as an interruption and went on to its own answer; a background
 *     agent's stop wrote `background_tasks_changed []`. An id that is no longer
 *     running is answered `success` too, so the answer proves nothing about the
 *     agent: its row follows the `task_notification`, never this request.
 *   - `{type:"control_request", request_id, request:{subtype:"initialize",
 *     perTaskStopAffordance:true}}`, the declaration the Agent SDK sends (Claude
 *     desktop's own client). Written BEFORE the first message, a later
 *     `interrupt` (the composer's Stop) ends the main turn and leaves the
 *     background agents running; they are stopped one by one. Written after the
 *     first message it is answered but has no effect (measured: the interrupt
 *     then killed the background agent), and without it the interrupt kills
 *     every background agent. Its answer carries the account and the command
 *     list, so the run's stream never journals it.
 */

/** The request id every Codevalanche `initialize` of a run starts with: its answer is not the stream's. */
const CLAUDE_CLI_RUN_INITIALIZE_REQUEST_PREFIX = "codevalanche_initialize_"

export function formatClaudeCliPerTaskStopAffordanceLine(
  requestId = `${CLAUDE_CLI_RUN_INITIALIZE_REQUEST_PREFIX}${randomUUID()}`,
  hooks?: import("./claudeCliTurnJournalHooks.ts").ClaudeCliJournalHooks,
): string {
  return `${JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "initialize", perTaskStopAffordance: true, ...(hooks ? { hooks } : {}) } })}\n`
}

/** The answer to a run's own `initialize`: never model output, never journaled. */
export function isClaudeCliRunInitializeResponse(frame: Readonly<Record<string, unknown>>): boolean {
  if (frame.type !== "control_response") return false
  const response = frame.response
  if (typeof response !== "object" || response === null) return false
  const requestId = (response as { request_id?: unknown }).request_id
  return typeof requestId === "string" && requestId.startsWith(CLAUDE_CLI_RUN_INITIALIZE_REQUEST_PREFIX)
}
