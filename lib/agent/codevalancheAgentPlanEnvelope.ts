import * as limits from "../generated/contracts/wire-constants/wire-constants.ts"
import { isRecord } from "../isRecord.ts"
/**
 * `codevalanche.agent_plan.v1` — the live plan snapshot a running external
 * harness publishes, so the transcript can show the same thing ChatGPT/Codex
 * show: a step list with pending/in-progress/done state, the current step, and
 * a one-line "what is it doing right now" activity.
 *
 * WHY ONE FORMAT FOR TWO HARNESSES. Claude Code declares its plan through the
 * `TodoWrite` tool; Codex declares it through an `item` of type `plan` (or the
 * older `todo_list` spelling) on the app-server protocol. Both collectors
 * translate their own harness's shape into THIS envelope before it ever
 * reaches `emit.stdout`, so the projection layer and the UI need exactly one
 * parser regardless of which harness produced it — the same precedent
 * `codevalanche.child_activity.v1` set for subagent rows.
 *
 * WHY `activity` IS STRUCTURED, NOT A SENTENCE. This envelope is written on
 * the SERVER (`lib/desktop/*`), which has no access to the viewer's locale —
 * a collector that formatted "Reading src/x.ts" itself would ship English to
 * every locale, silently, since it never touches a `.tsx` file the
 * localization scanner can see. So the wire carries only the RAW, untranslated
 * facts (`kind` plus an optional raw `target`/`toolName` — a file path, a
 * command, a query, a tool's own name), and the UI is the one place that
 * turns `kind` into words, through `studioT(...)`, in the viewer's language.
 *
 * WHY IT ALSO CARRIES `activity` WHEN THERE IS NO PLAN YET. The owner's
 * complaint was a bare "Working" pill with nothing under it. A harness that
 * has not called TodoWrite / published a plan item yet is still doing
 * something observable — reading a file, running a command — and that is
 * exactly what belongs on screen instead of a spinner with no words.
 */

export const CODEVALANCHE_AGENT_PLAN_FORMAT = "codevalanche.agent_plan.v1" as const

export type CodevalancheAgentPlanStepState = "pending" | "in_progress" | "done"

export type CodevalancheAgentPlanStep = Readonly<{
  id: string
  title: string
  state: CodevalancheAgentPlanStepState
}>

/**
 * What the run is currently doing, as FACTS rather than words. `target` is a
 * raw file path / shell command / search query — never translated, always
 * shown verbatim. `toolName` is the tool's own name (an MCP tool, an
 * unrecognized Claude tool) and is likewise raw. `thinking` and the
 * targetless kinds (`check`, `stop`) never carry either field.
 */
type CodevalancheAgentPlanActivityKind =
  | "read" | "edit" | "write" | "run" | "check" | "stop"
  | "search" | "fetch" | "web_search" | "tool" | "thinking"
  /** #141: the harness is compacting its own context (Claude Code, Codex). */
  | "compact"
  /** The deletion guard is still checking the next command (Codex, Full access). */
  | "guard"

export type CodevalancheAgentPlanActivity = Readonly<{
  kind: CodevalancheAgentPlanActivityKind
  target?: string
  toolName?: string
}>

export type CodevalancheAgentPlan = Readonly<{
  format: typeof CODEVALANCHE_AGENT_PLAN_FORMAT
  source: "claude_cli" | "codex_app_server" | "acp_agent"
  /** Stable for the whole run; lets a reader tell two runs' plans apart. */
  planId: string
  steps: readonly CodevalancheAgentPlanStep[]
  /** The step actively being worked, or null when none is marked in-progress. */
  currentStepId: string | null
  /** What is happening right now. Null when nothing is currently attributable. */
  activity: CodevalancheAgentPlanActivity | null
  updatedAt: string
}>

/** A step line is one sentence, not a paragraph. */
export const AGENT_PLAN_STEP_TITLE_MAX = limits.AGENT_PLAN_STEP_TITLE_MAX
/** Enough for a file path, a short command, or a search query — never a transcript. */
export const AGENT_PLAN_ACTIVITY_TARGET_MAX = limits.AGENT_PLAN_ACTIVITY_TARGET_MAX
/** A tool's own name; short by construction. */
export const AGENT_PLAN_ACTIVITY_TOOL_NAME_MAX = limits.AGENT_PLAN_ACTIVITY_TOOL_NAME_MAX
/** A plan a human can scan; a harness that emits more is spamming, not planning. */
export const AGENT_PLAN_MAX_STEPS = limits.AGENT_PLAN_MAX_STEPS

const AGENT_PLAN_SOURCES = new Set<CodevalancheAgentPlan["source"]>(["claude_cli", "codex_app_server", "acp_agent"])
const AGENT_PLAN_STEP_STATES = new Set<CodevalancheAgentPlanStepState>(["pending", "in_progress", "done"])
const AGENT_PLAN_ACTIVITY_KINDS = new Set<CodevalancheAgentPlanActivityKind>([
  "read", "edit", "write", "run", "check", "stop", "search", "fetch", "web_search", "tool", "thinking", "compact", "guard",
])

export function formatCodevalancheAgentPlanEnvelope(plan: Omit<CodevalancheAgentPlan, "format">): string {
  return `${JSON.stringify({
    format: CODEVALANCHE_AGENT_PLAN_FORMAT,
    ...plan,
  } satisfies CodevalancheAgentPlan)}\n`
}

export function readActivity(value: unknown): { ok: true; activity: CodevalancheAgentPlanActivity | null } | { ok: false } {
  if (value === null || value === undefined) return { ok: true, activity: null }
  if (!isRecord(value)) return { ok: false }
  if (typeof value.kind !== "string" || !AGENT_PLAN_ACTIVITY_KINDS.has(value.kind as CodevalancheAgentPlanActivityKind)) {
    return { ok: false }
  }
  if ("target" in value && value.target !== undefined && !isBoundedText(value.target, AGENT_PLAN_ACTIVITY_TARGET_MAX)) {
    return { ok: false }
  }
  if ("toolName" in value && value.toolName !== undefined && !isBoundedText(value.toolName, AGENT_PLAN_ACTIVITY_TOOL_NAME_MAX)) {
    return { ok: false }
  }
  return {
    ok: true,
    activity: {
      kind: value.kind as CodevalancheAgentPlanActivityKind,
      ...(typeof value.target === "string" ? { target: value.target.trim() } : {}),
      ...(typeof value.toolName === "string" ? { toolName: value.toolName.trim() } : {}),
    },
  }
}

export function parseCodevalancheAgentPlanEnvelope(value: unknown): CodevalancheAgentPlan | null {
  let parsed = value
  if (typeof value === "string") {
    const line = value.trim()
    if (!line) return null
    try {
      parsed = JSON.parse(line)
    } catch {
      return null
    }
  }
  if (!isRecord(parsed) || parsed.format !== CODEVALANCHE_AGENT_PLAN_FORMAT) return null
  if (typeof parsed.source !== "string" || !AGENT_PLAN_SOURCES.has(parsed.source as CodevalancheAgentPlan["source"])) return null
  if (!isBoundedText(parsed.planId, 200)) return null
  if (!Array.isArray(parsed.steps) || parsed.steps.length > AGENT_PLAN_MAX_STEPS) return null
  const steps: CodevalancheAgentPlanStep[] = []
  const seenIds = new Set<string>()
  for (const rawStep of parsed.steps) {
    if (!isRecord(rawStep)) return null
    if (!isBoundedText(rawStep.id, 160) || !isBoundedText(rawStep.title, AGENT_PLAN_STEP_TITLE_MAX)) return null
    if (typeof rawStep.state !== "string" || !AGENT_PLAN_STEP_STATES.has(rawStep.state as CodevalancheAgentPlanStepState)) return null
    const id = rawStep.id.trim()
    if (seenIds.has(id)) return null
    seenIds.add(id)
    steps.push({ id, title: rawStep.title.trim(), state: rawStep.state as CodevalancheAgentPlanStepState })
  }
  if (parsed.currentStepId !== null && parsed.currentStepId !== undefined) {
    if (!isBoundedText(parsed.currentStepId, 160) || !seenIds.has(parsed.currentStepId.trim())) return null
  }
  const activityResult = readActivity(parsed.activity)
  if (!activityResult.ok) return null
  if (!isIsoTimestamp(parsed.updatedAt)) return null
  return {
    format: CODEVALANCHE_AGENT_PLAN_FORMAT,
    source: parsed.source as CodevalancheAgentPlan["source"],
    planId: parsed.planId.trim(),
    steps,
    currentStepId: typeof parsed.currentStepId === "string" ? parsed.currentStepId.trim() : null,
    activity: activityResult.activity,
    updatedAt: parsed.updatedAt,
  }
}

function activitiesEqual(
  left: CodevalancheAgentPlanActivity | null,
  right: CodevalancheAgentPlanActivity | null,
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return left.kind === right.kind && left.target === right.target && left.toolName === right.toolName
}

/**
 * True when two plan snapshots would render identically, so a collector can
 * skip re-emitting an envelope that changes only `updatedAt`.
 */
export function codevalancheAgentPlansEqual(
  left: Pick<CodevalancheAgentPlan, "steps" | "currentStepId" | "activity">,
  right: Pick<CodevalancheAgentPlan, "steps" | "currentStepId" | "activity"> | null,
): boolean {
  if (!right) return false
  if (left.currentStepId !== right.currentStepId) return false
  if (!activitiesEqual(left.activity, right.activity)) return false
  if (left.steps.length !== right.steps.length) return false
  for (let index = 0; index < left.steps.length; index += 1) {
    const a = left.steps[index]
    const b = right.steps[index]
    if (a.id !== b.id || a.title !== b.title || a.state !== b.state) return false
  }
  return true
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}

function isBoundedText(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= maxLength
}

