import { redactExternalAgentText } from "../../../../../lib/agent/codevalancheAgentExternalAgentRun.ts"
import {
  CHILD_ACTIVITY_DETAIL_MAX,
  CHILD_ACTIVITY_RESULT_PREVIEW_MAX,
  type CodevalancheAgentChildActivity,
} from "../../../../../lib/agent/codevalancheAgentChildActivityEnvelope.ts"
import {
  AGENT_PLAN_MAX_STEPS,
  type CodevalancheAgentPlanActivity,
  AGENT_PLAN_STEP_TITLE_MAX,
  type CodevalancheAgentPlanStep,
  type CodevalancheAgentPlanStepState,
} from "../../../../../lib/agent/codevalancheAgentPlanEnvelope.ts"
import {
  CODEVALANCHE_NATIVE_SESSION_FINGERPRINT_FIELD,
  hashCodevalancheConversationHandoffSessionId,
} from "../../../../../lib/desktop/chat/server/index.ts"
import { isRecord } from "./claudeCliRunHelperUtils.ts"
import { readBoundedClaudeChildText } from "./claudeCliAskUserQuestion.ts"

// #63: a STANDALONE id only. A UUID that is a segment of a path or a file name
// (`uploads/<uuid>.png`, `C:\x\<uuid>\a.ts`) belongs to that path: scrubbing it
// recorded files the run wrote under paths that do not exist. The run's own
// session id is still scrubbed wherever it appears (`knownSessionIds`).
const CLAUDE_PROVIDER_SESSION_UUID_PATTERN = /(?<![\w./\\-])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![\w/\\-]|\.\w)/gi

export const CLAUDE_PROVIDER_SESSION_UUID_EXACT_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const CLAUDE_PROVIDER_SESSION_REDACTION = "[codevalanche-provider-session-redacted]"

/** Claude-only error/evidence scrubber; preserves surrounding error codes. */
export function redactClaudeProviderSessionIds(
  value: string,
  knownSessionIds: ReadonlySet<string> = new Set(),
): string {
  let redacted = value.replace(CLAUDE_PROVIDER_SESSION_UUID_PATTERN, CLAUDE_PROVIDER_SESSION_REDACTION)
  for (const sessionId of knownSessionIds) {
    if (!sessionId) continue
    redacted = redacted.replaceAll(sessionId, CLAUDE_PROVIDER_SESSION_REDACTION)
    redacted = redacted.replaceAll(sessionId.toUpperCase(), CLAUDE_PROVIDER_SESSION_REDACTION)
  }
  return redacted
}

export function readClaudeIdentityValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null
}

export function normalizeClaudeCliInitVersion(value: unknown): string | null {
  if (typeof value !== "string") return null
  const normalized = value.trim()
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(normalized) && normalized.length <= 64
    ? normalized
    : null
}

/**
 * #43 (live register, 10 Oct 2026): with `session_id` redacted, every Claude
 * run's durable record named the same placeholder, so the history handoff could
 * not tell its own turns from another session's. The run's own init frame keeps
 * the session's non-reversible key instead (the delivery receipt's key); the id
 * itself stays redacted. A value the frame carried under that name is dropped.
 */
export function withClaudeSessionFingerprint(event: Record<string, unknown>, redacted: unknown): unknown {
  if (event.type !== "system" || event.subtype !== "init" || !isRecord(redacted)) return redacted
  const frame: Record<string, unknown> = { ...redacted }
  delete frame[CODEVALANCHE_NATIVE_SESSION_FINGERPRINT_FIELD]
  return typeof event.session_id === "string" && CLAUDE_PROVIDER_SESSION_UUID_EXACT_PATTERN.test(event.session_id)
    ? { ...frame, [CODEVALANCHE_NATIVE_SESSION_FINGERPRINT_FIELD]: hashCodevalancheConversationHandoffSessionId(event.session_id) }
    : frame
}

export const CLAUDE_EVIDENCE_FIELD_MASKS: ReadonlyMap<string, string> = new Map(
  ["session_id", "sessionId", "cwd", "claude_code_version"].map(
    (key) => [key, "[codevalanche-control-plane-redacted]"] as const,
  ),
)

// `readClaudeUsageTokenCount` lived here and is deleted: a first-key-wins reader
// over a list of candidate usage field names, with no caller anywhere in lib/ or
// tests/. That shape is also the one the capability kernel exists to replace —
// a family reading its own usage by guessing at spellings — so keeping it around
// as a convenience would have left a second, unpinned way to do the thing the
// kernel now does through one door.

export function summarizeClaudeToolUses(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const summaries: string[] = []
  for (const block of content) {
    if (!isRecord(block) || block.type !== "tool_use") continue
    const name = typeof block.name === "string" ? block.name : "tool"
    const target = readClaudeToolTarget(block.input)
    summaries.push(target ? `claude tool: ${name} (${target})` : `claude tool: ${name}`)
  }
  return summaries
}

/** Native background task ids are opaque but bounded, never coerced or truncated. */
export function readClaudeBackgroundTaskId(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 200
    // eslint-disable-next-line no-control-regex -- ids must not carry control characters; the range is the check
    && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value) ? value : null
}

/** Null/omitted is the SDK's parent envelope; malformed lineage is never root. */
export function readClaudeEventParentToolUseId(event: Record<string, unknown>): string | null | undefined {
  const value = event.parent_tool_use_id
  if (value === null || value === undefined) return null
  return typeof value === "string" && value.length > 0 && value.length <= 200
    // eslint-disable-next-line no-control-regex -- ids must not carry control characters; the range is the check
    && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value) ? value : undefined
}

export function readClaudeNativeChildStarts(
  event: Record<string, unknown>,
  content: unknown,
): Array<Omit<CodevalancheAgentChildActivity, "format" | "source" | "status">> {
  if (!Array.isArray(content)) return []
  const parentChildId = readBoundedClaudeChildText(event.parent_tool_use_id, 200)
  const children: Array<Omit<CodevalancheAgentChildActivity, "format" | "source" | "status">> = []
  for (const block of content) {
    if (!isRecord(block) || block.type !== "tool_use") continue
    const toolName = typeof block.name === "string" ? block.name.trim().toLowerCase() : ""
    if (toolName !== "task" && toolName !== "agent") continue
    const childId = readBoundedClaudeChildText(block.id, 200)
    if (!childId) continue
    const input = isRecord(block.input) ? block.input : null
    const label = readBoundedClaudeChildText(input?.description, 160)
      || `${toolName === "task" ? "Task" : "Agent"} subagent`
    children.push({
      childId,
      parentChildId,
      label,
      role: readBoundedClaudeChildText(input?.subagent_type, 80),
    })
  }
  return children
}

export function readClaudeNativeChildResults(
  content: unknown,
): Array<{ childId: string; failed: boolean; preview: string | null }> {
  if (!Array.isArray(content)) return []
  const results: Array<{ childId: string; failed: boolean; preview: string | null }> = []
  for (const block of content) {
    if (!isRecord(block) || block.type !== "tool_result") continue
    const childId = readBoundedClaudeChildText(block.tool_use_id, 200)
    if (!childId) continue
    results.push({
      childId,
      failed: block.is_error === true,
      preview: readClaudeChildResultPreview(block.content),
    })
  }
  return results
}

/**
 * The head of what a child returned.
 *
 * Only the text is kept. A tool result can carry images and structured blocks,
 * and a preview that stringified them would put base64 into a row a person is
 * meant to read.
 */
function readClaudeChildResultPreview(content: unknown): string | null {
  const parts: string[] = []
  if (typeof content === "string") parts.push(content)
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text)
    }
  }
  const joined = redactExternalAgentText(parts.join("\n").trim())
  if (!joined) return null
  return joined.length > CHILD_ACTIVITY_RESULT_PREVIEW_MAX
    ? joined.slice(0, CHILD_ACTIVITY_RESULT_PREVIEW_MAX)
    : joined
}

/**
 * The child's latest visible step, from a nested assistant message.
 *
 * `parent_tool_use_id` is what makes this attributable: the same field the
 * start reader uses for nesting also tells us, on every later event, which
 * child produced it.
 */
export function readClaudeNativeChildStep(
  event: Record<string, unknown>,
  content: unknown,
): { childId: string; detail: string } | null {
  const childId = readBoundedClaudeChildText(event.parent_tool_use_id, 200)
  if (!childId || !Array.isArray(content)) return null
  for (const block of content) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue
    const firstLine = redactExternalAgentText(block.text).trim().split(/\r?\n/)[0]?.trim()
    if (!firstLine) continue
    return {
      childId,
      detail: firstLine.length > CHILD_ACTIVITY_DETAIL_MAX
        ? firstLine.slice(0, CHILD_ACTIVITY_DETAIL_MAX)
        : firstLine,
    }
  }
  return null
}

/**
 * Claude Code's own TodoWrite schema: `{content, status, activeForm}` per
 * item, `status` one of `pending`/`in_progress`/`completed`. The CLI resends
 * the FULL list on every call, so this always returns the whole current plan
 * rather than a delta — matching what `emitAgentPlan` treats as a snapshot.
 */
export function readClaudeTodoWritePlan(content: unknown): CodevalancheAgentPlanStep[] | null {
  if (!Array.isArray(content)) return null
  for (const block of content) {
    if (!isRecord(block) || block.type !== "tool_use" || block.name !== "TodoWrite") continue
    const todos = isRecord(block.input) && Array.isArray(block.input.todos) ? block.input.todos : null
    if (!todos) return null
    const steps: CodevalancheAgentPlanStep[] = []
    for (const [index, raw] of todos.entries()) {
      if (steps.length >= AGENT_PLAN_MAX_STEPS) break
      if (!isRecord(raw)) return null
      const stepTitle = readBoundedClaudeChildText(raw.content, AGENT_PLAN_STEP_TITLE_MAX)
      if (!stepTitle) return null
      const activeForm = readBoundedClaudeChildText(raw.activeForm, AGENT_PLAN_STEP_TITLE_MAX)
      const status = typeof raw.status === "string" ? raw.status.trim() : ""
      const state: CodevalancheAgentPlanStepState = status === "completed"
        ? "done"
        : status === "in_progress" ? "in_progress" : "pending"
      steps.push({
        id: `step_${index + 1}`,
        // The present-continuous form ("Fixing the bug") is what the CLI
        // itself displays while a step is active; the imperative form ("Fix
        // the bug") is what it declares for pending/done steps.
        title: state === "in_progress" && activeForm ? activeForm : stepTitle,
        state,
      })
    }
    return steps
  }
  return null
}

/** Maps a Claude tool's own name to a STRUCTURED activity kind — never English text.
 * The UI is the one place that turns a kind into words, in the viewer's language. */
const CLAUDE_TOOL_ACTIVITY_KINDS: Readonly<Record<string, CodevalancheAgentPlanActivity["kind"]>> = {
  read: "read",
  edit: "edit",
  write: "write",
  bash: "run",
  bashoutput: "check",
  killshell: "stop",
  grep: "search",
  glob: "search",
  webfetch: "fetch",
  websearch: "web_search",
  notebookedit: "edit",
}

/** What a tool is doing right now, as FACTS — the raw target/tool name, never a formatted sentence. */
function classifyClaudeToolActivity(name: string, input: unknown): CodevalancheAgentPlanActivity {
  const trimmedName = name.trim()
  const kind = CLAUDE_TOOL_ACTIVITY_KINDS[trimmedName.toLowerCase()]
  const target = readClaudeToolTarget(input)
  if (kind) return target ? { kind, target } : { kind }
  return target ? { kind: "tool", toolName: trimmedName || "tool", target } : { kind: "tool", toolName: trimmedName || "tool" }
}

/**
 * The main turn's OWN current tool call — never a subagent's (those already
 * get their own row via readClaudeNativeChildStarts, never TodoWrite
 * (that is the plan itself, not an activity under it), never AskUserQuestion
 * (that has its own dedicated surface).
 */
export function readClaudeTopLevelToolActivityStart(
  event: Record<string, unknown>,
  content: unknown,
): { id: string; activity: CodevalancheAgentPlanActivity } | null {
  if (event.parent_tool_use_id !== null && event.parent_tool_use_id !== undefined) return null
  if (!Array.isArray(content)) return null
  for (const block of content) {
    if (!isRecord(block) || block.type !== "tool_use") continue
    const name = typeof block.name === "string" ? block.name.trim() : ""
    const key = name.toLowerCase()
    if (!name || key === "todowrite" || key === "task" || key === "agent" || key === "askuserquestion") continue
    const id = readBoundedClaudeChildText(block.id, 200)
    if (!id) continue
    return { id, activity: classifyClaudeToolActivity(name, block.input) }
  }
  return null
}

function readClaudeToolTarget(input: unknown): string | null {
  if (!isRecord(input)) return null
  for (const key of ["file_path", "path", "command", "pattern"]) {
    const value = input[key]
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 160)
  }
  return null
}
