"use client"

import { ListChecks } from "@/components/ui/icons"
import { AgentPlan, type PlanStep } from "@/components/ui/agent-activity"
import { ChatCard } from "@/components/ui/chat-card"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheConversationTaskList } from "@/lib/agent/codevalancheConversationTasks.ts"
import { COMPOSER_RAIL_COLUMN_CLASS } from "./CodevalancheStudioChatCoordinationPanels"

/**
 * f64 (21 Nov 2026): the conversation's task list above the
 * composer -- what the agent wrote down to do and has not finished. Only a
 * step the agent is working on right now is marked current, so a list left
 * by a stopped or earlier turn never pretends to be running.
 */
export function CodevalancheStudioConversationTasks({ list, isRunningAgent }: { list: CodevalancheConversationTaskList; isRunningAgent: boolean }) {
  const steps: PlanStep[] = list.tasks.map(task => ({ id: task.id, label: task.title,
    status: task.state === "done" ? "done" : task.state === "in_progress" && isRunningAgent ? "current" : "pending" }))
  const progress = studioT("studio.coordinator.plan.progress", { done: list.doneCount, total: list.tasks.length })
  return (
    <div data-composer-banner-kind="tasks" className={`${COMPOSER_RAIL_COLUMN_CLASS} mb-2`}>
      <ChatCard data-testid="codevalanche-conversation-tasks" density="compact" icon={<ListChecks />} title={studioT("studio.core.tasks")} meta={progress}>
        <div className="max-h-[calc(var(--cv-chat-icon)*14)] overflow-y-auto">
          <AgentPlan steps={steps} label={`${studioT("studio.core.tasks")} · ${progress}`} />
        </div>
      </ChatCard>
    </div>
  )
}
