import type { CodevalancheWorkspaceConversationEntry } from "../../../../lib/codevalanche/workspace/schemas/delivery.ts"
import type { CodevalancheStudioChatMessageAttachment } from "../CodevalancheStudioChatMessageBody"
import { readCodevalancheClaudeNativeForkAnchor, readCodevalancheCodexNativeForkAnchor } from "../../../../lib/agent/codevalancheNativeForkAnchors.ts"
import { isRecord } from "../../../../lib/isRecord.ts"
import { mapStoredChatAttachmentsToPendingAttachments } from "./studioChatAttachmentModel.ts"

type EditedReportRow = Pick<CodevalancheWorkspaceConversationEntry, "kind" | "id" | "origin" | "relatedId" | "changedPaths" | "promptOrigin" | "body">
  & Partial<Pick<CodevalancheWorkspaceConversationEntry, "status" | "changedFiles" | "changedFileDiffs" | "coordinationFileDiffs" | "hasRuntimeGeneratedNormalSuccessReceipt">>
type SentEditScope = {workspaceId: string; conversationId: string; harnessId: string | null; older: boolean; running: boolean}
type SentEditRoute = {harnessId?: string; connectionId: string; driverId: string; harnessConnectionId?: string}
export type SentEditCut = {
  scope: SentEditScope
  row: EditedReportRow
  previous: EditedReportRow | null
  index: number
  entries: readonly EditedReportRow[]
  retryCandidate?: string
}

export function availableSentEdits(scope: SentEditScope, entries: readonly EditedReportRow[]) {
  const cuts = new Map<string, SentEditCut>()
  if (scope.running || (scope.harnessId !== "codex" && scope.harnessId !== "claude-code")) return cuts
  let previous: EditedReportRow | null = null
  let latest: SentEditCut | undefined
  for (const [index, row] of entries.entries()) {
    if (!row.id.startsWith("message:")) continue
    // A turn boundary is exact only at the beginning or after a recorded answer.
    // In particular a steer inside an answer cannot be split into a native turn.
    if (row.kind === "user" && !row.promptOrigin && row.relatedId && row.id === "message:desktop-run-user:" + row.relatedId
      && row.origin?.taskId === scope.conversationId
      && (previous ? previous.kind === "agent" && previous.relatedId && previous.origin : !scope.older)) {
      latest = {scope, row, previous, index, entries}
      cuts.set(row.id, latest)
    }
    previous = row
  }
  // Only the last local prompt and its own terminal failure receipt may
  // be replaced. A later message, steer or file change needs a real fork.
  if (latest?.row.relatedId) {
    const tail = entries.slice(latest.index).filter(entry => entry.id.startsWith("message:"))
    const id = latest.row.relatedId
    const answer = tail[1]
    if ((tail.length === 1 && latest.row.status === "blocked"
      || tail.length === 2 && answer?.kind === "agent" && answer.status === "blocked"
        && answer.id === "message:desktop-run-assistant:" + id && answer.relatedId === id
        && answer.origin?.taskId === scope.conversationId)
      && tail.every(entry => !entry.hasRuntimeGeneratedNormalSuccessReceipt && !entry.changedPaths.length
        && !entry.changedFiles?.length && !entry.changedFileDiffs?.length && !entry.coordinationFileDiffs?.length)) {
      latest.retryCandidate = id
    }
  }
  return cuts
}

const empty = (value: unknown) => Array.isArray(value) && value.length === 0

/** The engine wrote, as the run's only evidence, that the agent's process did not start: it got
 * no message. A helper that could not be shown gone proves nothing. */
function agentNeverStarted(state: Record<string, unknown>, tool: Record<string, unknown>) {
  return Array.isArray(state.evidence) && state.evidence.length > 0 && state.evidence.every(entry => {
    if (!isRecord(entry) || entry.kind !== "diagnostic" || entry.toolCallId !== tool.toolCallId || typeof entry.content !== "string") return false
    let start: unknown
    try { start = JSON.parse(entry.content) } catch { return false }
    return isRecord(start) && (start.format === "codevalanche.actor_spawn_failure.v1"
      ? start.actor === "claude" && typeof start.reason === "string" && !!start.reason.trim()
        && start.reason !== "contained process closure unconfirmed"
      : start.format === "codevalanche.codex_actor_failure.v1" && start.phase === "spawn" && start.role === "primary"
        && typeof start.code === "string" && !!start.code.trim() && start.code !== "process_closure_unconfirmed")
  })
}

/** A red row or a missing answer does not imply the agent never ran. */
export function failedBeforeAgentWork(cut: SentEditCut, state: unknown) {
  const id = cut.retryCandidate
  if (!id || !isRecord(state) || state.runId !== id || state.status !== "failed" || !state.finishedAt
    || !isRecord(state.workspace) || state.workspace.id !== cut.scope.workspaceId
    || state.workspace.conversationId !== cut.scope.conversationId
    || state.recovery !== null || state.pendingUserQuestion !== null || state.cancelRequested !== false
    || ![state.planProposals, state.externalDiffDecisions, state.degradedEvents, state.pendingApprovalIds].every(empty)
    || !Array.isArray(state.toolCalls)) return false
  if (!state.toolCalls.length) return empty(state.evidence)
  const [tool] = state.toolCalls
  return state.toolCalls.length === 1 && isRecord(tool) && tool.toolCallId === "external_" + id
    && tool.capabilityId === "external_agent.run" && tool.providerId === "external-agent" && tool.status === "failed"
    && isRecord(tool.error) && (agentNeverStarted(state, tool)
      || empty(state.evidence) && tool.error.code === "run_failed_before_tool_start" && tool.startedAt == null)
    && tool.output == null && tool.exitCode == null && empty(tool.stdout) && empty(tool.stderr)
}

export function sentEditFiles(files: readonly CodevalancheStudioChatMessageAttachment[], workspaceId: string) {
  if (files.some(file => file.origin === "agent" || !file.id || !file.batchId || file.batchId !== files[0]?.batchId)) return null
  return mapStoredChatAttachmentsToPendingAttachments(files, workspaceId)
}

/** Studio may suppress the control but cannot choose a thread, session or turn for the engine. */
export function matchesSentEditAnchor(cut: SentEditCut, choice: SentEditRoute, state: unknown) {
  if (!cut.previous || !isRecord(state) || state.runId !== cut.previous.relatedId
    || !isRecord(state.workspace) || state.workspace.id !== cut.scope.workspaceId
    || state.workspace.conversationId !== cut.previous.origin?.taskId
    || !isRecord(state.engine) || !isRecord(state.engine.modelChoice)
    || !Array.isArray(state.evidence) || !Array.isArray(state.toolCalls)) return false
  const recorded = state.engine.modelChoice
  if (recorded.harnessId !== cut.scope.harnessId || choice.harnessId !== recorded.harnessId
    || choice.connectionId !== recorded.connectionId || choice.driverId !== recorded.driverId
    || choice.harnessConnectionId !== recorded.harnessConnectionId) return false
  const evidence = {toolCalls: state.toolCalls, evidence: state.evidence}
  return choice.harnessId === "codex" ? !!readCodevalancheCodexNativeForkAnchor(evidence)
    : choice.harnessId === "claude-code" && !!readCodevalancheClaudeNativeForkAnchor(evidence)
}

export function acceptSentEditBranch(cut: SentEditCut, branch: unknown): string | null {
  if (!isRecord(branch) || typeof branch.id !== "string" || !branch.id.trim() || branch.id === cut.scope.conversationId
    || branch.forkedFromConversationId !== cut.scope.conversationId
    || branch.forkedFromRunId !== (cut.previous?.relatedId ?? null)
    || branch.forkedFromMessageId !== (cut.previous?.id.slice("message:".length) ?? null)) return null
  return branch.id
}

export type SentEditTurn = {runId: string; paths: string[]; unavailable?: boolean}

/** The journal compares each post-image at write time. Do not cross a refused
 * turn: the file on disk might also match a much older post-image by chance. */
export async function undoSentEditTurns(
  requested: boolean, newestFirst: readonly SentEditTurn[], current: () => boolean,
  undo: (id: string) => Promise<{ok: boolean; conflicts?: string[]}>,
): Promise<string[]> {
  if (!requested) return []
  for (const [index, turn] of newestFirst.entries()) {
    const result = !current() || turn.unavailable ? null : await undo(turn.runId).catch(() => null)
    if (!result?.ok || result.conflicts?.length) {
      const remaining = newestFirst.slice(index + (result?.ok ? 1 : 0))
      return [...new Set([...(result?.conflicts ?? []), ...remaining.flatMap(item => item.paths)])]
    }
  }
  return []
}
