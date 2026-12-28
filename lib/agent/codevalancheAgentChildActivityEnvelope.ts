import type { ChildActivityLine, ChildActivityStatus } from "../generated/contracts/agent-message/run-notices.ts"
import * as limits from "../generated/contracts/wire-constants/wire-constants.ts"
export const CODEVALANCHE_AGENT_CHILD_ACTIVITY_FORMAT = "codevalanche.child_activity.v1" satisfies ChildActivityLine["format"]
const LEGACY_CODEVALANCHE_AGENT_CHILD_ACTIVITY_FORMAT = "creator.child_activity.v1"

type CodevalancheAgentChildInheritedProfile = Readonly<{
  /** Native Codex children share the root thread configuration; this is not independent child usage telemetry. */
  evidence: "root_thread_configuration"
  modelId: string
  reasoningEffort: string
}>

/**
 * What the engine writes, plus what older runs hold.
 *
 * `stopped` is the harness's own word for a child that was ended before it
 * returned (Claude Code `task_notification` status `stopped`; a Codex subagent
 * `interrupted`/`shutdown`). It is neither a completion nor a failure, and
 * without it a subagent cut off half-way read "Done" (owner, 9 Oct 2026,
 * defect 10).
 *
 * `startedAt` and `updatedAt` say when the child was first observed alive and
 * when the envelope was written, on Codevalanche's clock rather than the
 * provider's. They are OPTIONAL here because envelopes written before this
 * contract existed have neither, and a reader that demanded them would drop the
 * history it was meant to display. A surface that shows elapsed time must
 * therefore be able to say nothing rather than show a zero.
 *
 * `detail` is the child's most recent visible step, in its own words: NOT
 * derived from the label, which is what the child was asked to do and never
 * changes. `resultPreview` is a bounded head of what the child returned, so its
 * result can be opened without keeping every child's transcript in memory.
 */
export type CodevalancheAgentChildActivity = Readonly<
  Omit<ChildActivityLine, "source" | "startedAt" | "updatedAt">
  & Partial<Pick<ChildActivityLine, "startedAt" | "updatedAt">>
  & {
    /** `zcode` / `gemini_cli` are read from the run's journal (`codevalancheAgentNativeSubagentSignals.ts`), never written as an envelope; `codex_app_server` is in older ones. */
    source: ChildActivityLine["source"] | "codex_app_server" | "zcode" | "gemini_cli"
  }
>

const CHILD_ACTIVITY_SOURCES = new Set<CodevalancheAgentChildActivity["source"]>([
  "claude_cli",
  "codex_app_server",
])
/** A step line is one sentence of context, not a transcript. */
export const CHILD_ACTIVITY_DETAIL_MAX = limits.CHILD_ACTIVITY_DETAIL_MAX
/** Enough to open a result without holding every child's full output. */
export const CHILD_ACTIVITY_RESULT_PREVIEW_MAX = limits.CHILD_ACTIVITY_RESULT_PREVIEW_MAX

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}

const CHILD_ACTIVITY_STATUSES = new Set(Object.keys({
  working: true, finished: true, failed: true, stopped: true,
} satisfies Record<ChildActivityStatus, true>))

export function parseCodevalancheAgentChildActivityEnvelope(value: unknown): CodevalancheAgentChildActivity | null {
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
  if (
    !isRecord(parsed)
    || (
      parsed.format !== CODEVALANCHE_AGENT_CHILD_ACTIVITY_FORMAT
      && parsed.format !== LEGACY_CODEVALANCHE_AGENT_CHILD_ACTIVITY_FORMAT
    )
  ) return null
  if (
    typeof parsed.source !== "string"
    || !CHILD_ACTIVITY_SOURCES.has(parsed.source as CodevalancheAgentChildActivity["source"])
  ) return null
  if (!isBoundedText(parsed.childId, 200) || !isBoundedText(parsed.label, 160)) return null
  if (parsed.parentChildId !== null && !isBoundedText(parsed.parentChildId, 200)) return null
  if (parsed.role !== null && !isBoundedText(parsed.role, 80)) return null
  if (
    typeof parsed.status !== "string"
    || !CHILD_ACTIVITY_STATUSES.has(parsed.status)
  ) return null
  if ("rootRunId" in parsed && !isBoundedText(parsed.rootRunId, 200)) return null
  if ("detail" in parsed && !isBoundedText(parsed.detail, CHILD_ACTIVITY_DETAIL_MAX)) return null
  if ("resultPreview" in parsed && !isBoundedText(parsed.resultPreview, CHILD_ACTIVITY_RESULT_PREVIEW_MAX)) return null
  if ("startedAt" in parsed && !isIsoTimestamp(parsed.startedAt)) return null
  if ("updatedAt" in parsed && !isIsoTimestamp(parsed.updatedAt)) return null
  if ("correlationId" in parsed && !isBoundedText(parsed.correlationId, 160)) return null
  if ("goalId" in parsed && !isBoundedText(parsed.goalId, 200)) return null
  let inheritedProfile: CodevalancheAgentChildInheritedProfile | null = null
  if ("inheritedProfile" in parsed) {
    if (!isRecord(parsed.inheritedProfile)
      || parsed.inheritedProfile.evidence !== "root_thread_configuration"
      || !isBoundedText(parsed.inheritedProfile.modelId, 160)
      || !isBoundedText(parsed.inheritedProfile.reasoningEffort, 40)) return null
    inheritedProfile = {
      evidence: "root_thread_configuration",
      modelId: parsed.inheritedProfile.modelId.trim(),
      reasoningEffort: parsed.inheritedProfile.reasoningEffort.trim(),
    }
  }
  return {
    format: CODEVALANCHE_AGENT_CHILD_ACTIVITY_FORMAT,
    source: parsed.source as CodevalancheAgentChildActivity["source"],
    childId: parsed.childId.trim(),
    parentChildId: typeof parsed.parentChildId === "string" ? parsed.parentChildId.trim() : null,
    label: parsed.label.trim(),
    role: typeof parsed.role === "string" ? parsed.role.trim() : null,
    status: parsed.status as ChildActivityStatus,
    ...(typeof parsed.rootRunId === "string" ? { rootRunId: parsed.rootRunId.trim() } : {}),
    ...(typeof parsed.correlationId === "string" ? { correlationId: parsed.correlationId.trim() } : {}),
    ...(typeof parsed.goalId === "string" ? { goalId: parsed.goalId.trim() } : {}),
    ...(typeof parsed.detail === "string" ? { detail: parsed.detail.trim() } : {}),
    ...(typeof parsed.resultPreview === "string" ? { resultPreview: parsed.resultPreview } : {}),
    ...(typeof parsed.startedAt === "string" ? { startedAt: parsed.startedAt } : {}),
    ...(typeof parsed.updatedAt === "string" ? { updatedAt: parsed.updatedAt } : {}),
    ...(inheritedProfile ? { inheritedProfile } : {}),
  }
}

function isBoundedText(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= maxLength
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}
