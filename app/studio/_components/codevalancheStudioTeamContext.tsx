"use client"

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react"
import { useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"
import { codevalancheStudioOwnerApprovalCount } from "./codevalancheStudioOwnerApprovalsModel.ts"
import { buildCodevalancheStudioTeam, type Team } from "./codevalancheStudioTeamModel.ts"
import { useCodevalancheStudioProjectDecisions } from "./useCodevalancheStudioProjectDecisions.ts"

type StudioTeam = {
  team: Team | null
  /** The project could not be read and nothing was known before. */
  failed: boolean
  /** The last update failed: the team is the one read at this time. */
  staleSinceMs: number | null
  retry(): void
  /** Opens the project panel, at its list. */
  openPanel?(): void
}

const TeamContext = createContext<StudioTeam | null>(null)
export const useCodevalancheStudioTeam = () => useContext(TeamContext)

type TeamFeedInput = { conversations?: readonly { id: string; title: string }[]; onOpenPanel?(): void }

/** F01: the project's team, read once for the Coordinator's header, its panel and their numbers. */
export function CodevalancheStudioTeamProvider({ children, ...source }: TeamFeedInput & { children: ReactNode }) {
  const [team, setTeam] = useState<StudioTeam | null>(null)
  return <TeamContext.Provider value={team}>
    <CodevalancheStudioPanelBoundary name="project-team"><TeamFeed {...source} onTeam={setTeam} /></CodevalancheStudioPanelBoundary>
    {children}
  </TeamContext.Provider>
}

/** Beside the conversation, not around it: a project that cannot be summed up never takes the chat with it. */
function TeamFeed(input: TeamFeedInput & { onTeam(team: StudioTeam | null): void }) {
  const surface = useCodevalancheStudioCoordinator()!, { t } = useCodevalancheStudioLocalization()
  const { workspaceId, conversationId, summary } = surface
  const conversations = useMemo(() => [{ id: conversationId, title: t("studio.coordinator.title") },
    ...(input.conversations ?? []).filter(row => row.id !== conversationId).map(row => ({ id: row.id, title: row.title }))], [input.conversations, conversationId, t])
  const project = useMemo(() => ({ id: workspaceId, coordinatorSummary: summary?.coordinatorConversationId === conversationId ? summary : null }), [workspaceId, conversationId, summary])
  const view = useCodevalancheStudioProjectDecisions({ project, conversations, active: true })
  const { overview } = surface
  const team = useMemo(() => overview ? buildCodevalancheStudioTeam({ workspaceId, overview, view, running: view.running,
    titles: new Map(conversations.map(row => [row.id, row.title])), coordinatorTitle: t("studio.coordinator.title"),
    unknownActions: codevalancheStudioOwnerApprovalCount(view.ownerApprovals) }) : null,
  [workspaceId, overview, view.waiting, view.waitingConversationIds, view.running, view.ownerApprovals, conversations, t])
  const value = useMemo<StudioTeam>(() => ({ team, failed: !team && surface.error === true, staleSinceMs: team ? surface.staleSinceMs ?? null : null,
    retry: view.refreshOverview, openPanel: input.onOpenPanel }), [team, surface.error, surface.staleSinceMs, view.refreshOverview, input.onOpenPanel])
  const { onTeam } = input
  useEffect(() => { onTeam(value) }, [value, onTeam])
  useEffect(() => () => onTeam(null), [workspaceId, conversationId, onTeam])
  return null
}
