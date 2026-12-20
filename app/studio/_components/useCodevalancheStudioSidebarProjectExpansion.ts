"use client"

import { useEffect, useRef, useState } from "react"

import type { CodevalancheStudioSidebarOrganizerState } from "./codevalancheStudioSidebarOrganizerModel"
import {
  isCodevalancheStudioSidebarProjectExpanded,
  setCodevalancheStudioSidebarProjectExpanded,
  settleCodevalancheStudioSidebarProjectSelection,
  type CodevalancheStudioSidebarProjectExpansion,
} from "./codevalancheStudioSidebarProjectExpansion.ts"

/**
 * The sidebar's project folders, open or closed (owner bug #161).
 *
 * The record lives in the organizer document, so it is mirrored to this boot's
 * cache and published to the durable UI state by the organizer's own effects —
 * the same path every other sidebar layout choice takes, and the reason it
 * survives a conversation switch, a remount and a restart alike.
 *
 * A folder changes on the user's own gesture, or opens because a conversation
 * in it was just opened (`settleCodevalancheStudioSidebarProjectSelection`).
 * Nothing here closes a folder on its own.
 */
export function useCodevalancheStudioSidebarProjectExpansion(input: {
  organizerState: CodevalancheStudioSidebarOrganizerState
  updateOrganizerState: (updater: (current: CodevalancheStudioSidebarOrganizerState) => CodevalancheStudioSidebarOrganizerState) => void
  selectedWorkspaceId: string
  selectedConversationId: string
  projectWorkspaceIds: readonly string[]
  loadWorkspaceConversations: (workspaceIds: string[]) => void
}) {
  const { organizerState, updateOrganizerState, selectedWorkspaceId, selectedConversationId } = input
  const projectIdsRef = useRef(input.projectWorkspaceIds)
  projectIdsRef.current = input.projectWorkspaceIds

  function updateExpansion(change: (current: CodevalancheStudioSidebarProjectExpansion | undefined) => CodevalancheStudioSidebarProjectExpansion) {
    updateOrganizerState((current) => {
      const projectExpansion = change(current.projectExpansion)
      return projectExpansion === current.projectExpansion ? current : { ...current, projectExpansion }
    })
  }

  // The selection moved: the folder it left keeps what it showed, the folder
  // of the conversation just opened opens. Shown from the very render that
  // moves (no frame with the folder shut), recorded right after. The first
  // selection of a mount is not a move — the record or the default holds.
  const [settled, setSettled] = useState({ workspaceId: selectedWorkspaceId, conversationId: selectedConversationId })
  const moved = settled.workspaceId !== selectedWorkspaceId || settled.conversationId !== selectedConversationId
  const settle = (current: CodevalancheStudioSidebarProjectExpansion | undefined) => settleCodevalancheStudioSidebarProjectSelection(current, {
    previousWorkspaceId: settled.workspaceId,
    nextWorkspaceId: selectedWorkspaceId,
    isProject: (workspaceId) => projectIdsRef.current.includes(workspaceId),
  })
  const expansion = moved ? settle(organizerState.projectExpansion) : organizerState.projectExpansion
  useEffect(() => {
    if (!moved) return
    updateExpansion(settle)
    setSettled({ workspaceId: selectedWorkspaceId, conversationId: selectedConversationId })
  })

  function isProjectExpanded(workspaceId: string) {
    return isCodevalancheStudioSidebarProjectExpanded(expansion, workspaceId, selectedWorkspaceId)
  }

  /** The folder's own click: the one gesture that closes it. */
  function toggleProject(workspaceId: string) {
    const expanded = !isProjectExpanded(workspaceId)
    updateExpansion((current) => setCodevalancheStudioSidebarProjectExpanded(current, workspaceId, expanded))
    if (expanded) input.loadWorkspaceConversations([workspaceId])
  }

  /** Opens a folder the user is about to work in (a project opened from its folder, its "+"). */
  function revealProject(workspaceId: string) {
    updateExpansion((current) => setCodevalancheStudioSidebarProjectExpanded(current, workspaceId, true))
  }

  return { isProjectExpanded, toggleProject, revealProject }
}
