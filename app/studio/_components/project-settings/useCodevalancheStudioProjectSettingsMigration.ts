"use client"

import { useEffect, useRef } from "react"
import { codevalancheStudioMissionIconKey, readCodevalancheStudioProjectIcons, writeCodevalancheStudioProjectIcon } from "../codevalancheStudioProjectIcons.ts"
import { readCodevalancheStudioProjectFolders, writeCodevalancheStudioProjectFolders } from "../codevalancheStudioProjectFolders.ts"
import type { useCodevalancheStudioProjectsSettings } from "../useCodevalancheStudioProjectsSettings.ts"
import { projectFoldersToReconcile, projectIconFromMission } from "./codevalancheStudioProjectSettingsMigration.ts"

/**
 * Runs the Missions → Projects data move for one project while its settings
 * window is open (see `codevalancheStudioProjectSettingsMigration.ts`). Each
 * step runs once per opening; a failed step changes nothing and is tried again
 * the next time the window opens.
 */
export function useCodevalancheStudioProjectSettingsMigration(input: {
  workspaceId: string
  coordinatorConversationId: string | null
  settings: ReturnType<typeof useCodevalancheStudioProjectsSettings>
}) {
  const iconDone = useRef(false), foldersDone = useRef(false)
  const { workspaceId, coordinatorConversationId, settings } = input
  // The icon: a local preference, no coordinator needed.
  useEffect(() => {
    if (iconDone.current || !coordinatorConversationId) return
    iconDone.current = true
    const icons = readCodevalancheStudioProjectIcons()
    const icon = projectIconFromMission(icons[workspaceId], icons[codevalancheStudioMissionIconKey(workspaceId, coordinatorConversationId)])
    if (icon) writeCodevalancheStudioProjectIcon(workspaceId, icon)
  }, [workspaceId, coordinatorConversationId])
  const view = settings.view, configuration = view?.configuration
  // n10 F3-V3: settings that cannot be read are replaced only by the owner's confirmed save, never by this move.
  const active = view?.configured === true && view.lifecycle === "active" && configuration?.unreadable !== true
  // The folders: the project's list learns the mission's; an active coordinator learns the project's.
  useEffect(() => {
    if (foldersDone.current || !configuration) return
    foldersDone.current = true
    const project = readCodevalancheStudioProjectFolders(workspaceId)
    const { addToProject, addToMission } = projectFoldersToReconcile(project, configuration.preapprovedFolderPaths)
    if (addToProject.length) writeCodevalancheStudioProjectFolders(workspaceId, [...project, ...addToProject])
    if (addToMission.length && active) void settings.changeConfiguration({ preapprovedFolderPaths: [...configuration.preapprovedFolderPaths, ...addToMission].slice(0, 32) })
  }, [workspaceId, configuration, active, settings])
  // The goal is NOT moved into the Instructions any more (Sol, 24 Nov 2026): the Coordinator
  // takes the owner's first message as the project's goal, so the move turned a one-off request
  // ("look through the project and tell me...") into a standing instruction for every later run.
  // The goal stays where the Coordinator keeps it (the project's goal and its goal.md memory).
}
