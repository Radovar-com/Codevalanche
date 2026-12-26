"use client"

import type { ReactNode } from "react"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { useCodevalancheStudioAgentWindowCoordinator } from "./CodevalancheStudioAgentWindowCoordinator.tsx"
import { codevalancheStudioTaskFailureText } from "./codevalancheStudioTeamText.ts"

/**
 * An empty conversation. An agent that failed before its first word has nothing else in its own: there the owner
 * reads why (N29), not an invitation to write a brief (`children`).
 */
export function CodevalancheStudioThreadNotStarted({ workspaceId, conversationId, children }: { workspaceId: string | undefined; conversationId: string; children: ReactNode }) {
  const { t } = useCodevalancheStudioLocalization()
  const coordinator = useCodevalancheStudioAgentWindowCoordinator()
  const task = coordinator && coordinator.workspaceId === workspaceId ? coordinator.overview?.tasks?.find(task => task.conversationId === conversationId) : null
  const failure = task ? codevalancheStudioTaskFailureText(task, t) : null
  if (!failure) return children
  return <div role="status" data-testid="thread-not-started">
    <p className="text-platform-body font-semibold text-[var(--codevalanche-neutral-900)]">{t("studio.coordinator.team.failed")}</p>
    <p className="mt-2 max-w-prose text-platform-caption leading-normal text-[var(--cv-fg-muted)]"><bdi>{failure}</bdi></p>
  </div>
}
