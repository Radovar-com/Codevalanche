/**
 * W6 items 16-18: the agent's own wake-ups, offered to a native harness.
 *
 * WHAT THIS IS. Claude Code has two ways to come back to work later without a
 * person typing: a self-scheduled "wake me in N" tick held by the parent
 * process, and a Monitor that turns new log lines or a process exit into a
 * message in the session. Codevalanche is a front-end over the native
 * harnesses, so it offers the same two doors as tools, through the same MCP /
 * dynamic-tool surface the harness already sees for the preview and the
 * browser:
 *
 *   wake_after     a one-shot timer, 60 s to 1 h, with the agent's reason;
 *   monitor_start  watch a log file (new lines, optional filter) or a process
 *                  id (its exit), woken only when one of those happens;
 *   wake_cancel    cancel one pending wake-up or monitor of THIS conversation;
 *   wake_list      read-only list of this conversation's pending ones.
 *
 * A wake-up never calls a model while it waits. When it fires it becomes ONE
 * new turn in the SAME conversation, queued through the conversation's own
 * durable prompt queue (the door a person's follow-up uses), so the run owner,
 * the model selection, approvals and pause/stop stay exactly what they are.
 * The turn text names the reason (item 18): timer, monitor_line, monitor_exit,
 * or catch_up for a timer that came due while the app was closed.
 *
 * Remote kill switch: `wakeTool` (timers, the whole surface) and
 * `processMonitor` (monitor_start). Disabled = the tools are not offered and
 * nothing fires, which is the previous behaviour exactly.
 *
 * Descriptions say what each tool does and nothing more: no tool of ours tells
 * the model to prefer it over its own (owner, 9 Oct 2026, live register #31).
 */

import { isCodevalancheFeatureRemotelyDisabled } from "./codevalancheDesktopRemoteKillSwitch.ts"

export type CodevalancheWakeToolName = "wake_after" | "monitor_start" | "wake_cancel" | "wake_list"

const CODEVALANCHE_WAKE_MIN_DELAY_SECONDS = 60
const CODEVALANCHE_WAKE_MAX_DELAY_SECONDS = 3_600
const CODEVALANCHE_WAKE_REASON_MAX_CHARS = 2_000
const CODEVALANCHE_MONITOR_MAX_MINUTES = 1_440
const CODEVALANCHE_MONITOR_FILTER_MAX_CHARS = 500

export type CodevalancheWakeToolResult = {
  readonly ok: boolean
  readonly result?: Record<string, unknown>
  readonly error?: string
}

/** The scoped port a native adapter receives: bound to one run, one conversation. */
export type CodevalancheDesktopWakeHost = {
  readonly monitorsOffered: boolean
  request(input: {
    readonly runId: string
    readonly workspaceRoot: string
    readonly tool: CodevalancheWakeToolName
    readonly arguments: Record<string, unknown>
  }, signal?: AbortSignal): Promise<CodevalancheWakeToolResult>
}

export type CodevalancheDesktopWakeHostResolver = (input: {
  readonly runId: string
  readonly workspaceId: string
  readonly conversationId: string
  readonly workspaceRoot: string
}) => Promise<CodevalancheDesktopWakeHost | undefined>

const schema = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
})

const reason = {
  type: "string",
  minLength: 1,
  maxLength: CODEVALANCHE_WAKE_REASON_MAX_CHARS,
  description: "Why you want to be woken up. It is given back to you in the wake-up message.",
}

const wakeTools = [
  {
    name: "wake_after",
    description: `Schedule a one-time wake-up for this conversation after delaySeconds (${CODEVALANCHE_WAKE_MIN_DELAY_SECONDS}-${CODEVALANCHE_WAKE_MAX_DELAY_SECONDS}). When it fires, Codevalanche sends a new message to this same conversation with your reason. Nothing runs and no tokens are used while waiting. Returns the wake-up id.`,
    inputSchema: schema({
      delaySeconds: { type: "integer", minimum: CODEVALANCHE_WAKE_MIN_DELAY_SECONDS, maximum: CODEVALANCHE_WAKE_MAX_DELAY_SECONDS, description: "Seconds from now." },
      reason,
    }, ["delaySeconds", "reason"]),
  },
  {
    name: "monitor_start",
    description: "Watch a log file for new lines, or a running process for its exit, and wake this conversation only when that happens: new lines (optionally only those matching filter, a JavaScript regular expression) or the process exiting. Codevalanche watches locally; no model is called while nothing happens. Returns the monitor id.",
    inputSchema: schema({
      file: { type: "string", minLength: 1, maxLength: 4_096, description: "A log file inside the project folder (absolute, or relative to the project root) to follow from its current end." },
      pid: { type: "integer", minimum: 1, description: "Process id to watch; you are woken when it exits." },
      filter: { type: "string", minLength: 1, maxLength: CODEVALANCHE_MONITOR_FILTER_MAX_CHARS, description: "Only lines matching this regular expression wake you." },
      maxMinutes: { type: "integer", minimum: 1, maximum: CODEVALANCHE_MONITOR_MAX_MINUTES, description: `Stop watching after this many minutes (default and maximum ${CODEVALANCHE_MONITOR_MAX_MINUTES}).` },
      reason,
    }, ["reason"]),
  },
  {
    name: "wake_cancel",
    description: "Cancel one pending wake-up or monitor of this conversation by its id.",
    inputSchema: schema({ id: { type: "string", minLength: 1, maxLength: 128 } }, ["id"]),
  },
  {
    name: "wake_list",
    description: "List this conversation's pending wake-ups and active monitors. Read-only.",
    inputSchema: schema({}, []),
  },
] as const

function offeredTools(monitorsOffered: boolean) {
  return wakeTools.filter((tool) => monitorsOffered || tool.name !== "monitor_start")
}

export function listCodevalancheWakeMcpTools(monitorsOffered = true) {
  return offeredTools(monitorsOffered).map((tool) => ({
    ...tool,
    annotations: {
      readOnlyHint: tool.name === "wake_list",
      destructiveHint: false,
      idempotentHint: tool.name === "wake_list" || tool.name === "wake_cancel",
      openWorldHint: false,
    },
  }))
}

export function listCodevalancheWakeDynamicTools(monitorsOffered = true) {
  return offeredTools(monitorsOffered).map((tool) => ({ type: "function" as const, ...tool, deferLoading: false }))
}

export function isCodevalancheWakeToolName(value: unknown): value is CodevalancheWakeToolName {
  return typeof value === "string" && wakeTools.some((tool) => tool.name === value)
}

/** Whether the remote kill switch leaves the wake surface (and monitors) on. */
export function readCodevalancheWakeFeatureState(
  isDisabled: (featureId: string) => boolean = isCodevalancheFeatureRemotelyDisabled,
): { wakeTool: boolean; processMonitor: boolean } {
  const wakeTool = !isDisabled("wakeTool")
  return { wakeTool, processMonitor: wakeTool && !isDisabled("processMonitor") }
}

export async function executeCodevalancheWakeTool(input: {
  host: CodevalancheDesktopWakeHost
  runId: string
  workspaceRoot: string
  tool: CodevalancheWakeToolName
  arguments: Record<string, unknown>
  signal?: AbortSignal
}): Promise<CodevalancheWakeToolResult> {
  const definition = wakeTools.find((tool) => tool.name === input.tool)
  if (!definition) throw new Error("wake_tool_unavailable")
  if (definition.name === "monitor_start" && !input.host.monitorsOffered) throw new Error("wake_tool_unavailable")
  const allowed = new Set(Object.keys(definition.inputSchema.properties))
  if (Object.keys(input.arguments).some((key) => !allowed.has(key))) throw new Error("wake_tool_arguments_invalid")
  if (!input.runId || !input.workspaceRoot) throw new Error("wake_tool_binding_missing")
  if (input.signal?.aborted) throw new DOMException("Run cancelled", "AbortError")
  return input.host.request({
    runId: input.runId,
    workspaceRoot: input.workspaceRoot,
    tool: input.tool,
    arguments: input.arguments,
  }, input.signal)
}

function wakeAnswerText(result: CodevalancheWakeToolResult): string {
  return JSON.stringify(result)
}

export function projectCodevalancheWakeMcpResult(result: CodevalancheWakeToolResult) {
  return { content: [{ type: "text" as const, text: wakeAnswerText(result) }], ...(!result.ok ? { isError: true } : {}) }
}

export function projectCodevalancheWakeCodexResult(result: CodevalancheWakeToolResult) {
  return { success: result.ok, contentItems: [{ type: "inputText" as const, text: wakeAnswerText(result) }] }
}
