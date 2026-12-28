import type { ArcadePlaces } from "@/components/arcade/page.tsx"
import { findCodevalancheHarness } from "@/lib/ai/codevalancheHarnessRegistry.ts"
import { codevalancheRouteFetch } from "@/lib/client-runtime/codevalancheRouteRequest.ts"
import { isDraftWorkspaceConversationId, type CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { resolveCodevalancheModelSourceCatalogKind } from "@/lib/desktop/codevalancheDesktopModelSource.ts"
import type { ArcadeStudio } from "./codevalancheArcadeEntry.ts"
import { displayCodevalancheStudioConversationTitle } from "./codevalancheStudioConversationTitleDisplay"
import { createCodevalancheStudioConversation } from "./codevalancheStudioCreateConversation.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { createCodevalancheStudioHub } from "./codevalancheStudioNewHub.ts"
import { CODEVALANCHE_STUDIO_PROJECT_KIND_TOOLS, readCodevalancheStudioProjectSetup, writeCodevalancheStudioProjectSetup } from "./codevalancheStudioProjectKind.ts"
import { fetchStudioAppUiState } from "./containers/studioDurableUiStateClient.ts"
import { readCurrentRunningWorkSnapshot } from "./useCodevalancheRunningWork"

/** A conversation as Arcade names it: the same key the chat on screen answers with. */
const arcadeConversationKey = (workspaceId: string, conversationId: string) => JSON.stringify([workspaceId, conversationId])
const NEW_PROJECT = "new"
/** Enough to find the conversation a person has in mind, short enough to read. */
const SHOWN = 8

function readKey(key: string): readonly string[] {
  try {
    const parts: unknown = JSON.parse(key)
    return Array.isArray(parts) && parts.every(part => typeof part === "string") ? parts : []
  } catch { return [] }
}

/** Only what the conversation, or the person's last choice, says. */
function agentOf({ modelPreference }: Pick<CodevalancheWorkspaceConversationSummary, "modelPreference">) {
  const choice = modelPreference?.modelChoice
  const harness = choice?.harnessId ? findCodevalancheHarness(choice.harnessId) : null
  return choice && harness ? { name: harness.label, subscription: resolveCodevalancheModelSourceCatalogKind(choice.driverId) === "subscription" } : undefined
}

async function createConversation(workspaceId: string, title: string) {
  const id = await createCodevalancheStudioConversation(codevalancheRouteFetch, workspaceId, title)
  if (!id) throw new CodevalancheStudioError("arcade_conversation_unavailable")
  return id
}

/** `made` keeps a project whose first conversation could not be made: the next try goes on from it. */
export function arcadePlaces(studio: ArcadeStudio, made: { current: string | undefined } = { current: undefined }): ArcadePlaces {
  const gameProjects = () => {
    const games = studio.projects.filter(project => readCodevalancheStudioProjectSetup(project.id)?.kind === "game")
    const current = studio.projects.find(project => project.id === studio.selected.workspaceId)
    return { games, current, first: games.find(project => project === current) ?? games[0] }
  }
  const known = (id: string | undefined) => studio.projects.find(project => project.id === id) ?? studio.archived().find(project => project.id === id)
  /** Where a new game would go. */
  const fresh = () => {
    const { first } = gameProjects()
    return first ? JSON.stringify([first.id]) : NEW_PROJECT
  }
  return {
    list() {
      const { games, current, first } = gameProjects()
      const projects = [...new Set([first, current, ...games])].filter(project => project !== undefined)
      const busy = new Set(readCurrentRunningWorkSnapshot().items.map(item => item.conversationId))
      const conversations = projects.flatMap(project => (studio.conversations(project.id) ?? [])
        .filter(item => !item.archived && !item.coordinatorIntent && !item.internalVoiceParentConversationId && !isDraftWorkspaceConversationId(item.id) && !busy.has(item.id))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, SHOWN)
        .map(item => ({ id: arcadeConversationKey(project.id, item.id), project: project.name,
          conversation: displayCodevalancheStudioConversationTitle(item.title), agent: agentOf(item) })))
      return [
        ...first ? [] : [{ id: NEW_PROJECT, project: "" }],
        ...projects.map(project => ({ id: JSON.stringify([project.id]), project: project.name })),
        ...conversations,
      ]
    },
    async newOnSubscription() {
      // A new conversation opens on the agent chosen last anywhere in the app.
      const saved = await fetchStudioAppUiState()
      return agentOf({ modelPreference: saved?.lastModelChoicePreference })?.subscription === true
    },
    mayOpen(id) {
      const [workspaceId, conversationId] = readKey(id)
      return studio.mayOpen(workspaceId, conversationId)
    },
    async open(id, title, projectName) {
      const [workspaceId, conversationId] = readKey(id)
      if (workspaceId && conversationId) {
        studio.reveal(workspaceId, conversationId)
        return id
      }
      const kept = made.current
      let project = workspaceId || kept
      if (!project) {
        const created = await createCodevalancheStudioHub({ name: projectName, goal: "", icon: null, context: { kind: "none" }, coordinator: false },
          { fetch: codevalancheRouteFetch, subject: undefined, openCoordinator: () => Promise.reject(new CodevalancheStudioError("arcade_conversation_unavailable")) })
        project = made.current = created.workspaceId
        // Not kept means only that the project shows every tool.
        writeCodevalancheStudioProjectSetup(project, { kind: "game", tools: CODEVALANCHE_STUDIO_PROJECT_KIND_TOOLS.game })
      }
      let conversation
      try { conversation = await createConversation(project, title) } catch (error) {
        if (project === made.current) {
          // Kept from an earlier try and still in no list: it is gone.
          if (kept && !studio.projects.some(item => item.id === project)) made.current = undefined
          else studio.projectMade()
        }
        throw error
      }
      if (project === made.current) made.current = undefined
      studio.reveal(project, conversation, !workspaceId)
      return arcadeConversationKey(project, conversation)
    },
    reveal(key) {
      const [workspaceId, conversationId] = readKey(key ?? "")
      if (!workspaceId || !conversationId || !known(workspaceId)) return false
      // Conversations not read yet get the benefit of the doubt.
      if (studio.conversations(workspaceId)?.some(item => item.id === conversationId && !item.archived) === false) return false
      studio.reveal(workspaceId, conversationId)
      return true
    },
    origin(key) {
      const [workspaceId, conversationId] = readKey(key ?? "")
      if (!workspaceId || !conversationId) return undefined
      const project = known(workspaceId)
      if (!project) {
        // An empty list may still be on its way. Otherwise the project is gone too.
        return studio.projects.length ? { gone: fresh() } : undefined
      }
      const conversations = studio.conversations(project.id)
      if (!conversations) return undefined
      const found = conversations.find(item => item.id === conversationId)
      if (found) return found.archived ? undefined : { title: displayCodevalancheStudioConversationTitle(found.title), project: project.name }
      return { gone: studio.projects.includes(project) ? JSON.stringify([project.id]) : fresh() }
    },
  }
}
