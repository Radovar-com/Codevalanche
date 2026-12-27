import { liveSettingApplied, readEffortReceipt, type LiveSettingApplied } from "../../../../lib/agent/codevalancheLiveControlReplies.ts"
import { permissionPolicy, readPermissionReceipt, validPermissionInput } from "../../../../lib/agent/codevalancheRunPermission.ts"
import type { CodevalancheNativePermission } from "@/lib/ai/codevalancheNativePermission"
import { agentMessageRoutes, type AgentMessageRequests } from "../../../../lib/generated/contracts/agent-message/index.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"

/**
 * Owner, 11 Oct 2026: the permission picker is usable while a run works, as in
 * Claude Code's terminal and in Codex. The composer keeps the new selection for
 * the next run. An admitted turn keeps its permission binding for its entire
 * lifetime, including the product's own tools and native approvals.
 *
 * Owner, 14 Oct 2026: the effort and the model pickers too, and the composer
 * SAYS what happened to a pick made mid-run: "applied now" only when the
 * harness confirmed it on the running turn, otherwise "from your next message"
 * (true either way: the composer's selection is what the next run sends). A
 * model is never handed to a running turn: Claude Code documents `set_model`
 * as "Sets the model to use for subsequent conversation turns", Codex's
 * `thread/settings/update` `model` as "for subsequent turns" (its running-turn
 * `turn/settings/update` is experimental and unmeasured), and a turn never
 * changes harness family. A failed request changes nothing but the note.
 */
type AgentChatLiveSetting = "permission" | "effort" | "model"
export type AgentChatLiveSettingOutcome = { readonly setting: AgentChatLiveSetting; readonly applied: LiveSettingApplied }
type ShowSetting = (outcome: AgentChatLiveSettingOutcome) => void
export type AgentChatLiveSettingReport = ShowSetting & { readonly reserve?: () => ShowSetting }
type ModelBinding = {
  readonly connectionId?: string | null
  readonly modelId?: string | null
  readonly harnessId?: string | null
  readonly harnessConnectionId?: string | null
} | null | undefined

/** The run's id, or null when no run of this conversation is working. */
function runSegment(runId: string | null | undefined): string | null {
  const id = runId?.trim()
  return id || null
}

// A change of permission, effort or model for the running agent (28 Nov 2026,
// Ș3) waits as long as a local read, 35 s: before, an engine that never
// answered left it unsettled forever. An unanswered change is reported as
// "from the next message", the same as any answer that is not the door's
// confirmed "live".
function postToRun(runId: string, url: string, body: unknown, fetchImpl?: typeof fetch): ReturnType<typeof readEffortReceipt> {
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
  return (fetchImpl ? fetchImpl(url, init) : requestCodevalancheRoute(url, { ...init, timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS }))
    .then((response) => readEffortReceipt(response, runId)).catch(() => null)
}

export function sendAgentChatLiveNativePermission(input: {
  runId: string | null | undefined
  permission: CodevalancheNativePermission
  fetchImpl?: typeof fetch
}): ReturnType<typeof readPermissionReceipt> | null {
  const run = runSegment(input.runId)
  if (!run) return null
  const body = { permission: input.permission } satisfies AgentMessageRequests["runs.permissionMode"]
  if (!validPermissionInput(run, body)) return null
  const route = agentMessageRoutes["runs.permissionMode"]
  const init = { method: route.method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
  const pending = input.fetchImpl ? input.fetchImpl(route.path(run), init)
    : requestCodevalancheRoute(route.path(run), { ...init, timeoutMs: permissionPolicy.deadlines.clientAttempt.value })
  return pending.then(response => readPermissionReceipt(response, run)).catch(() => null)
}

export function sendAgentChatLiveEffort(input: {
  runId: string | null | undefined
  /** The composer's level, or null for "Default". */
  effort: string | null
  /** The binding the level was picked for: the run takes it only for its own model. */
  modelChoice: ModelBinding
  fetchImpl?: typeof fetch
}): ReturnType<typeof readEffortReceipt> | null {
  const choice = input.modelChoice
  const modelChoice = choice
    ? { connectionId: choice.connectionId ?? null, modelId: choice.modelId ?? null, harnessId: choice.harnessId ?? null, harnessConnectionId: choice.harnessConnectionId ?? null }
    : null
  const run = runSegment(input.runId)
  return run ? postToRun(run, agentMessageRoutes["runs.effort"].path(run), { effort: input.effort, modelChoice } satisfies AgentMessageRequests["runs.effort"], input.fetchImpl) : null
}

function reportWhenAnswered(sent: Promise<unknown> | null, setting: AgentChatLiveSetting, report: AgentChatLiveSettingReport | undefined): void {
  const show = report?.reserve?.() ?? report
  if (sent && show) void sent.then((answer) => show({ setting, applied: liveSettingApplied(answer) }))
}


/** Each run's live permission requests, one after the other (a later pick never lands first). */
const permissionChains = new Map<string, Promise<unknown>>()

/**
 * 1.1.69.5 (Maintainer, 16 Nov 2026): a permission picked while a run works takes effect as its CLI
 * does it. Every pick goes to the working run, which decides. Claude Code changes the running
 * session's mode at once (`set_permission_mode`, the terminal's Shift+Tab; measured on
 * 2.1.325). Codex keeps the running turn's mode ("The running turn keeps its own.", its core
 * `update_settings_if`), so the run answers `next_turn` and its new mode is the next message's,
 * as in the Codex CLI; the app adds nothing. The note says "applied now" only on the run's
 * confirmed answer. The composer keeps every pick for the next message either way.
 */
export function withAgentChatLiveNativePermission(
  select: (permission: CodevalancheNativePermission) => void,
  readRunningRunId: () => string | null | undefined,
  report?: AgentChatLiveSettingReport,
  /**
   * The conversation's last run. Its Claude Code may still wait for a background command and start
   * a turn by itself, so a pick made meanwhile goes to it too; the engine passes on a stricter one only.
   */
  readLastRunId?: () => string | null | undefined,
): (permission: CodevalancheNativePermission) => void {
  return (permission) => {
    select(permission)
    const workingRunId = readRunningRunId()?.trim()
    // A pick without a live run has no note, but still supersedes any pending one.
    if (!workingRunId) report?.reserve?.()
    const runId = workingRunId || (permission.contractId === "claude-code" ? readLastRunId?.()?.trim() : null)
    if (!runId) return
    const previous = permissionChains.get(runId) ?? Promise.resolve()
    const sent = previous.then(() => sendAgentChatLiveNativePermission({ runId, permission }))
    const settled = sent.catch(() => null)
    permissionChains.set(runId, settled)
    void settled.then(() => { if (permissionChains.get(runId) === settled) permissionChains.delete(runId) })
    if (workingRunId) reportWhenAnswered(settled, "permission", report)
  }
}

/**
 * The effort picker's handler, the same way: kept first (it is what the next
 * run sends), then handed to a working run of this conversation. `select`
 * answers false when the composer refused the pick; nothing is sent then.
 */
export function withAgentChatLiveEffort(
  select: (level: string) => boolean | void,
  read: { readonly runId: () => string | null | undefined; readonly modelChoice: () => ModelBinding },
  report?: AgentChatLiveSettingReport,
): (level: string) => void {
  return (level) => {
    if (select(level) === false) return
    const sent = sendAgentChatLiveEffort({ runId: read.runId(), effort: level.trim() ? level : null, modelChoice: read.modelChoice() })
    reportWhenAnswered(sent, "effort", report)
  }
}

/**
 * The model picker's handlers: a model picked while a run works is the next
 * message's (see above), so nothing is sent; the composer only says so. The
 * plain pick's `select` answers whether the next message's binding changed. A
 * level picked WITH the model already selected is an effort change.
 */
export function withAgentChatLiveModel(
  select: (modelId: string) => boolean | void,
  readRunningRunId: () => string | null | undefined,
  report?: AgentChatLiveSettingReport,
): (modelId: string) => void {
  return (modelId) => {
    if (select(modelId) === true && report && readRunningRunId()?.trim()) report({ setting: "model", applied: "next_turn" })
  }
}

export function withAgentChatLiveModelAndEffort(
  select: (modelId: string, level: string) => boolean | void,
  read: {
    readonly runId: () => string | null | undefined
    readonly selectedModelId: () => string | null | undefined
    readonly modelChoice: () => ModelBinding
  },
  report?: AgentChatLiveSettingReport,
): (modelId: string, level: string) => void {
  return (modelId, level) => {
    const previous = read.selectedModelId() ?? null
    if (select(modelId, level) === false) return
    if (modelId !== previous) {
      if (report && read.runId()?.trim()) report({ setting: "model", applied: "next_turn" })
      return
    }
    reportWhenAnswered(sendAgentChatLiveEffort({ runId: read.runId(), effort: level.trim() ? level : null, modelChoice: read.modelChoice() }), "effort", report)
  }
}
