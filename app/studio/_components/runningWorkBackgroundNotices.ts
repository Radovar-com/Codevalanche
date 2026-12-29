import { notificationSessionScope } from "../../../lib/desktop/notifications/notificationStateRead.ts"
import { studioRequest } from "../../../lib/client-runtime/studioRequest.ts"
import { noticeStatus, statePolicy } from "../../../lib/agent/codevalanchePassiveReads.ts"
import { invalidRunId } from "../../../lib/agent/codevalancheRunRecoveryRead.ts"
import { agentMessageRoutes } from "../../../lib/generated/contracts/agent-message/index.ts"
import type { CodevalancheRunningWorkItem } from "../../../lib/agent/codevalancheAgentRunningWork.ts"
import { fetchCodevalancheStudioAutomationRuns } from "./codevalancheStudioAutomationsData.ts"
import { notifyRunningWorkFailure, queueRunningWorkCompletion } from "./runningWorkCompletions.ts"
import { subscribeCodevalancheRunningWorkAnswers } from "./useCodevalancheRunningWork.ts"

/**
 * An automation runs where nobody has it on screen: the open conversation
 * reports only itself, so an automation's end reached nobody. What a run asks
 * is told by the projects' own list of running work.
 *
 * The event ids are the open conversation's own: the host shows each once,
 * whichever of the two (or of two windows) is first.
 */
const AUTOMATION_RUN = "run_automation_"
const PROJECT_ROUTINE = "atm_mission_"

type NoticedRow = Pick<CodevalancheRunningWorkItem, "runId" | "workspaceId" | "workspaceRoot" | "conversationId">

async function announceAutomationEnd(row: NoticedRow) {
  if (invalidRunId(row.runId)) return
  const [run, ledger] = await Promise.all([
    studioRequest(agentMessageRoutes["runs.read"].path(row.runId), {
      method: agentMessageRoutes["runs.read"].method, timeoutMs: statePolicy.deadlines.notice.value,
    }),
    fetchCodevalancheStudioAutomationRuns({ workspaceRoot: row.workspaceRoot!, workspaceId: row.workspaceId, limit: 100 }),
  ])
  // A project's scheduled task is a turn of its Coordinator, which speaks for it.
  const owned = ledger.runs.find(item => item.agentRunId === row.runId)
  if (!owned || owned.automationId.startsWith(PROJECT_ROUTINE)) return
  const event = { workspaceId: row.workspaceId!, workspaceName: "", conversationId: row.conversationId!, providerTaskId: row.runId }
  const status = noticeStatus(run.ok, run.body, row)
  if (status === "failed") await notifyRunningWorkFailure(event)
  else if (status === "finished") await queueRunningWorkCompletion(event)
}

export function observeBackgroundRunNotices() {
  let scope: string | null = null
  let automations = new Map<string, NoticedRow>()
  return subscribeCodevalancheRunningWorkAnswers(items => {
    const current = notificationSessionScope()
    if (scope !== current) {
      scope = current
      automations = new Map()
    }
    if (!current) return
    const running = new Map<string, NoticedRow>(items.filter(row => row.runId.startsWith(AUTOMATION_RUN) && row.workspaceId && row.workspaceRoot && row.conversationId)
      .map(row => [row.runId, row]))
    // An absent row is not proof of an end: the run itself is asked how it ended.
    for (const [runId, row] of automations) if (!running.has(runId)) void announceAutomationEnd(row).catch(() => { /* best effort */ })
    automations = running
  })
}
