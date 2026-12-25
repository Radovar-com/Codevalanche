import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"
import type { CodevalancheChatEvent } from "./codevalancheChatEvent.ts"
import { readVercelResult } from "../desktop/codevalancheDesktopVercelView.ts"
import type { VercelResultView } from "../desktop/codevalancheDesktopVercelView.ts"
import { readCodevalancheAgentToolOutputText } from "./codevalancheAgentToolOutputText.ts"
import { CODEVALANCHE_AGENT_CHILD_ACTIVITY_FORMAT, parseCodevalancheAgentChildActivityEnvelope, type CodevalancheAgentChildActivity } from "./codevalancheAgentChildActivityEnvelope.ts"
import { createCodevalancheAgentNativeSubagentActivityState } from "./codevalancheAgentNativeSubagentSignals.ts"
import { createCodevalancheCodexSubagentFold, isCodevalancheCodexSubagentItemType, type CodevalancheCodexSubagent } from "./codevalancheAgentCodexSubagents.ts"
import { parseCodevalancheAgentPlanEnvelope, type CodevalancheAgentPlan } from "./codevalancheAgentPlanEnvelope.ts"
import { readCodevalancheHarnessContextValue, createLiveCodevalancheAgentContextOccupancyReader, isCodevalancheNativeContextReset, type CodevalancheAgentContextOccupancyReport } from "./codevalancheAgentContextOccupancy.ts"
import { normalizeCodevalancheHarnessPermissionModeReport, CODEVALANCHE_HARNESS_PERMISSION_MODE_FORMAT, type CodevalancheHarnessPermissionModeReport } from "./codevalancheHarnessPermissionModeReport.ts"
import { presentCodevalancheAgentStudioTimelineEvents } from "./codevalancheAgentStudioTimelineEvents.ts"
import { redactCodevalancheAgentStudioProjectionText } from "./codevalancheAgentStudioProjectionRedaction.ts"
import { findCodevalancheAgentStudioOlderPendingApprovals, findCodevalancheAgentStudioPendingApproval, findCodevalancheAgentStudioRestartClosedApproval } from "./codevalancheAgentStudioPendingApproval.ts"
import { findPendingRemoteApproval, wasCodevalancheAgentRunStoppedWhenAppClosed } from "./codevalancheAgentStudioRunHistorySignals.ts"
import { resolveCodevalancheAgentRecoveryChoices } from "./codevalancheAgentInterruptedRunRecovery.ts"
import type { CodevalancheAgentStudioTimelineItem } from "./codevalancheAgentStudioProjectionTypes.ts"
import { hasCodevalancheAgentRunStatusCapability } from "./codevalancheAgentRunStatusTable.ts"

/** Reducer-owned display facts. Selectors never scan the source journal again. */
export function createCodevalancheChatPresentationState(options: { state?: CodevalancheAgentRunState; harnessId?: string | null; full?: boolean } = {}) {
  const readContext = createLiveCodevalancheAgentContextOccupancyReader({ selectedModelId: options.state?.engine?.selectedModelId?.trim() || "", connectionId: options.state?.engine?.modelChoice?.connectionId ?? "", modelChoice: options.state?.engine?.modelChoice })
  let contextOccupancy: CodevalancheAgentContextOccupancyReport | null = null
  let contextOccupancyInvalidated = false
  const latestByChild = new Map<string, CodevalancheAgentChildActivity>()
  const codexSubagents = createCodevalancheCodexSubagentFold()
  const native = createCodevalancheAgentNativeSubagentActivityState({ harnessId: options.harnessId })
  const approvals: CodevalancheAgentEvent[] = []
  const approvalAnswers: CodevalancheAgentEvent[] = []
  const toolLifecycle: CodevalancheAgentEvent[] = []
  const recoveryOutput: CodevalancheAgentEvent[] = []
  const toolInputs = new Map<string, unknown>()
  let timelineTail: CodevalancheChatEvent[] = []
  const positions = new Map<CodevalancheAgentEvent, number>()
  let nextPosition = 0
  let latestContextPosition = -1
  let latestPermissionPosition = -1
  let codexSubagentSeen = false
  let plan: CodevalancheAgentPlan | null = null
  let configuredAutoCompactTokenLimit: number | null = null
  let harnessPermissionMode: CodevalancheHarnessPermissionModeReport | null = null
  let vercelResults: Array<{ position: number; result: VercelResultView }> = []
  // Tipar 3: tools whose agent has answered with its own output (not the app's launch report).
  const answeredTools = new Set<string>()

  return {
    apply(normalized: CodevalancheChatEvent) {
      const event = normalized.recordedEvent
      const position = normalized.position ?? nextPosition++
      if (event.kind === "approval.requested" || event.kind === "tool.requested" || event.kind === "tool.started" || event.kind === "approval.granted" || event.kind === "approval.batched" || event.kind === "approval.rejected") positions.set(event, position)
      if (event.kind === "approval.requested") approvals.push(event)
      if (event.kind === "approval.granted" || event.kind === "approval.batched" || event.kind === "approval.rejected") approvalAnswers.push(event)
      if (event.kind === "tool.requested" || event.kind === "tool.started") toolLifecycle.push(event)
      if (event.kind === "tool.stdout") recoveryOutput.push(event)
      if (options.full) {
        if (event.runId === options.state?.runId) {
          const reading = readContext(event)
          if (isCodevalancheNativeContextReset(event)) {
            contextOccupancy = null
            contextOccupancyInvalidated = true
          } else if (reading) {
            contextOccupancy = reading
            contextOccupancyInvalidated = false
          }
        }
        timelineTail = [...timelineTail.slice(-15), normalized]
        if (event.kind === "tool.requested") {
          const payload = event.payload as { toolCallId?: unknown; input?: unknown } | null
          if (typeof payload?.toolCallId === "string" && payload.toolCallId) toolInputs.set(payload.toolCallId, payload.input)
        }
        const chunk = readCodevalancheAgentToolOutputText(event)
        const context = chunk === null ? null : readCodevalancheHarnessContextValue(normalized.wire)
        if (context?.configuredAutoCompactTokenLimit && position > latestContextPosition) {
          configuredAutoCompactTokenLimit = context.configuredAutoCompactTokenLimit
          latestContextPosition = position
        }
        const wire = normalized.wire && typeof normalized.wire === "object" ? normalized.wire as Record<string, unknown> : null
        const permission = event.kind === "tool.stdout" && wire?.format === CODEVALANCHE_HARNESS_PERMISSION_MODE_FORMAT
          ? normalizeCodevalancheHarnessPermissionModeReport(wire) : null
        if (permission && position > latestPermissionPosition) {
          harnessPermissionMode = permission
          latestPermissionPosition = position
        }
        if (event.kind === "evidence.added") {
          const payload = event.payload as { providerId?: unknown; content?: unknown } | null
          if (payload?.providerId === "vercel-cli" && typeof payload.content === "string") {
            try {
              const record = normalized.wire as { kind?: unknown; result?: unknown } | null
              const result = record?.kind === "vercel.result" ? readVercelResult(record.result) : null
              if (result) vercelResults = [...vercelResults, { position, result }]
            } catch { /* Non-result evidence is still represented in the timeline. */ }
          }
        }
      }
      if (event.kind === "tool.stdout") {
        const toolCallId = (event.payload as { toolCallId?: unknown } | null)?.toolCallId
        const wire = normalized.wire && typeof normalized.wire === "object" ? normalized.wire as Record<string, unknown> : null
        if (typeof toolCallId === "string" && wire?.format !== CODEVALANCHE_HARNESS_PERMISSION_MODE_FORMAT) answeredTools.add(toolCallId)
      }
      native.accept(event)
      const chunk = event.kind === "evidence.added" && options.harnessId && options.harnessId !== "codex"
        ? null : readCodevalancheAgentToolOutputText(event)
      if (chunk !== null) {
        const wire = normalized.wire && typeof normalized.wire === "object" && !Array.isArray(normalized.wire)
          ? normalized.wire as Record<string, unknown> : null
        const raw = wire?.raw && typeof wire.raw === "object" && !Array.isArray(wire.raw) ? wire.raw as Record<string, unknown> : null
        const item = raw?.item && typeof raw.item === "object" && !Array.isArray(raw.item) ? raw.item as Record<string, unknown> : null
        const codexItem = /^\{"schema":"(?:codevalanche|creator)\.harness_semantic_event\.v1","harnessId":"codex","eventType":"item[/.](?:started|completed)"/u.test(chunk.slice(0, 160))
          && (chunk.includes("\"subAgentActivity\"") || chunk.includes("\"collabAgentToolCall\"")) && item && isCodevalancheCodexSubagentItemType(item.type) ? item : null
        if (codexItem) {
          const atMs = Date.parse(event.ts)
          if (codexSubagents.accept({ item: codexItem, atMs: Number.isFinite(atMs) ? atMs : null }).length > 0) codexSubagentSeen = true
        } else {
          const activity = parseCodevalancheAgentChildActivityEnvelope(wire)
          if (activity) latestByChild.set(activity.childId, { ...activity,
            label: redactCodevalancheAgentStudioProjectionText(activity.label),
            role: activity.role ? redactCodevalancheAgentStudioProjectionText(activity.role) : null,
          })
        }
      }
      if (event.kind === "tool.stdout") {
        const next = parseCodevalancheAgentPlanEnvelope(normalized.wire)
        if (next) plan = { ...next,
          steps: next.steps.map(step => ({ ...step, title: redactCodevalancheAgentStudioProjectionText(step.title) })),
          activity: next.activity ? { kind: next.activity.kind,
            ...(next.activity.target ? { target: redactCodevalancheAgentStudioProjectionText(next.activity.target) } : {}),
            ...(next.activity.toolName ? { toolName: redactCodevalancheAgentStudioProjectionText(next.activity.toolName) } : {}),
          } : null,
        }
      }
    },
    snapshot(state: CodevalancheAgentRunState) {
      const children = new Map(latestByChild)
      // P09 P6: the run has ended when the engine says so (`state.status`), not when a page holds a lifecycle event.
      const runEnded = hasCodevalancheAgentRunStatusCapability(state.status, "terminal")
      if (codexSubagentSeen) {
        const subagents = codexSubagents.list()
        for (const child of subagents) children.set(child.threadId, presentCodevalancheCodexSubagentActivity(child, subagents, runEnded))
      }
      for (const activity of native.snapshot(runEnded, state.finishedAt)) children.set(activity.childId, activity)
      const timeline: CodevalancheAgentStudioTimelineItem[] = timelineTail.flatMap(normalized => {
        const event = normalized.recordedEvent
        return presentCodevalancheAgentStudioTimelineEvents(event, toolInputs, { value: normalized.wire }).map((presentation, index) => ({
        id: `${event.runId}:${event.seq}:${event.kind}:${index}`, seq: event.seq, ts: event.ts, kind: event.kind,
        label: presentation.label, detail: presentation.detail ? redactCodevalancheAgentStudioProjectionText(presentation.detail) : null, tone: presentation.tone,
      })) })
      const byInput = (left: CodevalancheAgentEvent, right: CodevalancheAgentEvent) => (positions.get(left) ?? 0) - (positions.get(right) ?? 0)
      const approvalEvents = [...approvals, ...toolLifecycle].sort(byInput)
      return {
        childActivities: [...children.values()].slice(-24), agentPlan: plan, timeline, answeredTools: new Set(answeredTools),
        configuredAutoCompactTokenLimit, harnessPermissionMode, contextOccupancy, contextOccupancyInvalidated, vercelResults: [...vercelResults].sort((left, right) => left.position - right.position).map(item => item.result),
        pendingRemoteApproval: findPendingRemoteApproval(state, [...approvals].sort(byInput)),
        pendingApproval: findCodevalancheAgentStudioPendingApproval(state, approvalEvents)
          ?? findCodevalancheAgentStudioRestartClosedApproval(state, [...approvalEvents, ...approvalAnswers].sort(byInput)),
        olderPendingApprovals: findCodevalancheAgentStudioOlderPendingApprovals(state, approvalEvents),
        stoppedWhenClosed: wasCodevalancheAgentRunStoppedWhenAppClosed(state),
        recoveryChoices: state.status === "interrupted" ? resolveCodevalancheAgentRecoveryChoices({ state, events: recoveryOutput }) : null,
      }
    },
  }
}

function presentCodevalancheCodexSubagentActivity(
  subagent: CodevalancheCodexSubagent,
  all: readonly CodevalancheCodexSubagent[],
  runEnded: boolean,
): CodevalancheAgentChildActivity {
  const taskLine = (subagent.task ?? "").split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? ""
  const label = boundCodexSubagentText(subagent.name || taskLine || "subagent", 160)
  const parentPath = subagent.path ? subagent.path.replace(/\/+[^/]*\/*$/u, "") : ""
  const parent = parentPath ? all.find((other) => other !== subagent && other.path === parentPath) : undefined
  // Codex's own `interrupted`/`shutdown` is a stop, not a failure (defect 10).
  const status: CodevalancheAgentChildActivity["status"] = subagent.status === "running"
    ? runEnded ? "failed" : "working"
    : subagent.status === "done" ? "finished" : subagent.status === "stopped" ? "stopped" : "failed"
  const detail = subagent.name && taskLine ? boundCodexSubagentText(taskLine, 200) : ""
  const result = subagent.result ? boundCodexSubagentText(subagent.result, 4_000) : ""
  return {
    format: CODEVALANCHE_AGENT_CHILD_ACTIVITY_FORMAT,
    source: "codex_app_server",
    childId: boundCodexSubagentText(subagent.threadId, 200),
    parentChildId: parent ? boundCodexSubagentText(parent.threadId, 200) : null,
    label: redactCodevalancheAgentStudioProjectionText(label),
    role: null,
    status,
    ...(subagent.firstSeenAtMs !== null ? { startedAt: new Date(subagent.firstSeenAtMs).toISOString() } : {}),
    ...(subagent.updatedAtMs !== null ? { updatedAt: new Date(subagent.updatedAtMs).toISOString() } : {}),
    ...(detail ? { detail: redactCodevalancheAgentStudioProjectionText(detail) } : {}),
    ...(result ? { resultPreview: redactCodevalancheAgentStudioProjectionText(result) } : {}),
  }
}

function boundCodexSubagentText(text: string, limit: number): string {
  const trimmed = text.trim()
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1).trimEnd()}…` : trimmed
}

