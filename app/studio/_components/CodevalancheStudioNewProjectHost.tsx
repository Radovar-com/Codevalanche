"use client"

import { useEffect, useState } from "react"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { CodevalancheStudioNewHubDialog } from "./CodevalancheStudioNewHubDialog"
import { holdCodevalancheStudioNewProjectWindow } from "./codevalancheStudioNewProjectDoor"
import { openArcadeWorkshop } from "./codevalancheArcadeEntry.ts"
import { isNewProjectFormat, isNewProjectTemplate, type NewProjectChoice } from "./codevalancheStudioNewProject.ts"
import { requestStudioVideoOpen } from "./codevalancheStudioVideoOpen.ts"
import { openCodevalancheStudioBoardProject } from "./codevalancheStudioHomeBoardsStore.ts"
import type { StudioComposerDraftStorageSubject } from "./containers/studioComposerDraftStorage.ts"

export const CODEVALANCHE_STUDIO_PROJECT_CREATED_EVENT = "codevalanche:studio-project-created"

/**
 * Mounts the one "New project" dialog at the Shell root so every door (Home
 * boards, Composer shelf, Open page, Fresh profile / Empty state, collapsed
 * sidebar) opens the exact same window instead of falling back to an OS folder
 * picker when the sidebar is unmounted.
 */
export function CodevalancheStudioNewProjectHost(input: {
  subject: StudioComposerDraftStorageSubject | undefined
  onNavigateWorkspace: (navigation: {
    workspaceId: string
    workspaceName: string
    conversationId: string
    conversationTitle: string
  }) => void
  router: { push: (href: string) => void; refresh: () => void }
}) {
  const [open, setOpen] = useState(false)
  const [choice, setChoice] = useState<NewProjectChoice>()
  useEffect(() => holdCodevalancheStudioNewProjectWindow(next => { setChoice(next); setOpen(true) }), [])
  return (
    <CodevalancheStudioNewHubDialog
      variant="project"
      open={open}
      choice={choice}
      onOpenChange={setOpen}
      subject={input.subject}
      openCoordinator={(workspaceId, signal) =>
        import("./ProjectCoordinatorRow").then((module) => module.openProjectCoordinatorConversation(workspaceId, signal))}
      onCreated={(created) => {
        window.dispatchEvent(new Event(CODEVALANCHE_STUDIO_PROJECT_CREATED_EVENT))
        openCodevalancheStudioBoardProject(created.workspaceId)
        input.onNavigateWorkspace({
          workspaceId: created.workspaceId,
          workspaceName: created.name,
          conversationId: created.conversationId,
          conversationTitle: created.conversationId === DRAFT_WORKSPACE_CONVERSATION_ID ? studioT("studio.core.newConversation")
            : created.coordinator ? studioT("studio.coordinator.title") : created.name,
        })
        const at = { workspaceId: created.workspaceId, conversationId: created.conversationId }
        if (at.conversationId !== DRAFT_WORKSPACE_CONVERSATION_ID) {
          const idea = created.idea ?? null
          if (created.setup?.kind === "video") requestStudioVideoOpen({ ...at, start: { format: isNewProjectFormat(idea) ? idea : "tiktok" } })
          if (created.setup?.kind === "game") openArcadeWorkshop({ ...at, template: isNewProjectTemplate(idea) ? idea : undefined })
        }
        input.router.push(created.href)
        input.router.refresh()
      }}
    />
  )
}
