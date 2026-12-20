import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import { CODEVALANCHE_AGENT_PLAN_FORMAT, parseCodevalancheAgentPlanEnvelope, type CodevalancheAgentPlan, type CodevalancheAgentPlanStep } from "./codevalancheAgentPlanEnvelope.ts"
import { redactCodevalancheAgentStudioProjectionText } from "./codevalancheAgentStudioProjectionRedaction.ts"
import { readCodevalancheAgentToolOutputText } from "./codevalancheAgentToolOutputText.ts"

/**
 * f64 (21 Nov 2026): the agent's own task list -- Claude Code's
 * TodoWrite, Codex's plan item -- kept per conversation. A turn that does not
 * write a new list leaves the last one in place, the way the CLI itself keeps
 * it, and it is read back from the runs' own journals, so it is the same after
 * a restart. The Rust history row (`history_running::run_tasks`) derives the
 * same rows from the same lines; the fn3 oracle holds the two together.
 */
export type { CodevalancheAgentPlanStep as CodevalancheConversationTask } from "./codevalancheAgentPlanEnvelope.ts"

function tasksOf(plan: Pick<CodevalancheAgentPlan, "steps"> | null | undefined): CodevalancheAgentPlanStep[] | null {
  if (!plan || plan.steps.length === 0) return null
  return plan.steps.map(step => ({ id: step.id, title: redactCodevalancheAgentStudioProjectionText(step.title), state: step.state }))
}

/** The last task list one run published, or null. Only lines naming the plan format are parsed. */
export function readCodevalancheRunTasks(sortedEvents: readonly CodevalancheAgentEvent[]): CodevalancheAgentPlanStep[] | null {
  let last: CodevalancheAgentPlanStep[] | null = null
  for (const event of sortedEvents) {
    if (event.kind !== "tool.stdout") continue
    const line = readCodevalancheAgentToolOutputText(event)
    if (!line || !line.includes(CODEVALANCHE_AGENT_PLAN_FORMAT)) continue
    const tasks = tasksOf(parseCodevalancheAgentPlanEnvelope(line))
    if (tasks) last = tasks
  }
  return last
}

export type CodevalancheConversationTaskList = {
  tasks: CodevalancheAgentPlanStep[]
  doneCount: number
  /** The live turn is writing this list right now (its rows already stand in the transcript). */
  live: boolean
}

/**
 * The list a conversation shows: the running turn's own list while it has
 * one, else the newest earlier run of this conversation that left one.
 */
export function selectCodevalancheConversationTaskList(input: {
  conversationId: string | null | undefined
  liveRunId: string | null | undefined
  livePlan: Pick<CodevalancheAgentPlan, "steps"> | null | undefined
  runHistory: readonly { runId: string; conversationId: string | null; lastTs: string; lastSeq: number; tasks?: readonly CodevalancheAgentPlanStep[] }[]
}): CodevalancheConversationTaskList | null {
  const live = tasksOf(input.livePlan)
  const conversationId = input.conversationId?.trim()
  const remembered = live ? null : conversationId ? [...input.runHistory]
    .filter(run => run.conversationId === conversationId && run.tasks && run.tasks.length > 0)
    .sort((left, right) => right.lastTs.localeCompare(left.lastTs) || right.lastSeq - left.lastSeq)[0] ?? null : null
  // The live run's history row may already carry the same list; the live one wins either way.
  const tasks = live ?? (remembered?.tasks ? [...remembered.tasks] : null)
  if (!tasks) return null
  return { tasks, doneCount: tasks.filter(task => task.state === "done").length, live: live !== null && Boolean(input.liveRunId) }
}

/**
 * Plan in chat 3 (Maintainer, 7 Dec 2026, variant A): never shown. The plan stands
 * in the conversation itself -- with its ticks while the turn works, under the
 * turn's "Worked for … ›" line once it ends, open there when it was left
 * unfinished -- so a card above the composer would only say it twice.
 * (Before: shown while something was left to do and the running turn was not
 * already listing it.)
 */
export function shouldShowCodevalancheConversationTasks(list: CodevalancheConversationTaskList | null, _isRunningAgent: boolean): list is CodevalancheConversationTaskList {
  void list
  return false
}

/** The chat panel's one call: the list this conversation shows now, or null. */
export function selectShownCodevalancheConversationTasks(input: {
  conversationId: string | null | undefined
  isRunningAgent?: boolean
  desktopAgentProjection?: { runId: string | null; agentPlan: Pick<CodevalancheAgentPlan, "steps"> | null } | null
  desktopAgentRunHistory?: Parameters<typeof selectCodevalancheConversationTaskList>[0]["runHistory"] | null
}): CodevalancheConversationTaskList | null {
  const list = selectCodevalancheConversationTaskList({ conversationId: input.conversationId, liveRunId: input.desktopAgentProjection?.runId,
    livePlan: input.desktopAgentProjection?.agentPlan, runHistory: input.desktopAgentRunHistory ?? [] })
  return shouldShowCodevalancheConversationTasks(list, Boolean(input.isRunningAgent)) ? list : null
}
