import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useRouter } from "next/navigation"
import type { Dispatch, SetStateAction } from "react"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { DRAFT_WORKSPACE_CONVERSATION_ID, type CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import { hasVisibleCodevalancheWorkspaceName } from "@/lib/codevalanche/workspace/workspaceNamePolicy.ts"
import { archiveCodevalancheStudioProjectChats, settleCodevalancheStudioProjectChatMutations } from "./codevalancheStudioProjectChatsArchive"
import { readCodevalancheStudioProjectPins, writeCodevalancheStudioProjectPins } from "./codevalancheStudioProjectPins.ts"
import {
  CodevalancheStudioServerRefusalError,
  describeCodevalancheStudioProjectDeleteRefusal,
  formatCodevalancheStudioFailure,
  formatCodevalancheStudioProjectRenameFailure,
  readCodevalancheStudioFailureReason,
  readCodevalancheStudioServerReason,
} from "./codevalancheStudioFailureMessage"
import { buildStudioConversationHref, fetchWorkspaceConversationList, mutateConversation, sortConversationsByUpdatedAt } from "./codevalancheStudioConversationData"
import { describeCodevalancheStudioWorkspaceRevealOutcome, revealCodevalancheStudioWorkspaceRoot } from "./codevalancheStudioFileExternalActions"
import type { CodevalancheStudioConversationSidebar } from "./CodevalancheStudioConversationSidebar"
import { announceCodevalancheStudioWorkspaceRemoved, readCodevalancheStudioNewBarEnabled } from "./codevalancheStudioProjectTabsStore.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

type SidebarInput = Parameters<typeof CodevalancheStudioConversationSidebar>[0]

type Input = {
  conversationsForWorkspace: (workspaceId: string) => CodevalancheWorkspaceConversationSummary[] | null
  orderedWorkspaces: CodevalancheWorkspaceSummary[]
  /** The project on screen; removing any other one leaves the person where they are. */
  activeWorkspaceId?: string
  router: ReturnType<typeof useRouter>
  setError: SidebarInput["setError"]
  projectPendingRename: CodevalancheWorkspaceSummary | null
  setProjectPendingRename: Dispatch<SetStateAction<CodevalancheWorkspaceSummary | null>>
  projectRenameValue: string
  setProjectRenameValue: Dispatch<SetStateAction<string>>
  isRenamingProject: boolean
  setIsRenamingProject: Dispatch<SetStateAction<boolean>>
  projectPendingRemoval: CodevalancheWorkspaceSummary | null
  setProjectPendingRemoval: (workspace: CodevalancheWorkspaceSummary | null) => void
  isRemovingProject: boolean
  setIsRemovingProject: Dispatch<SetStateAction<boolean>>
  projectPendingArchive: CodevalancheWorkspaceSummary | null
  setProjectPendingArchive: (workspace: CodevalancheWorkspaceSummary | null) => void
  isArchivingProjectChats: boolean
  setIsArchivingProjectChats: Dispatch<SetStateAction<boolean>>
  setProjectActionError: Dispatch<SetStateAction<string | null>>
  setPinnedProjectIds: Dispatch<SetStateAction<Record<string, true>>>
  getPinnedProjectIds?: () => Record<string, true>
}

export function createCodevalancheStudioSidebarProjectActions(input: Input) {
  const {
    conversationsForWorkspace, orderedWorkspaces, router, setError,
    projectPendingRename, setProjectPendingRename, projectRenameValue, setProjectRenameValue,
    isRenamingProject, setIsRenamingProject, projectPendingRemoval, setProjectPendingRemoval,
    isRemovingProject, setIsRemovingProject, projectPendingArchive, setProjectPendingArchive,
    isArchivingProjectChats, setIsArchivingProjectChats, setProjectActionError, setPinnedProjectIds,
  } = input
  function openProjectRename(workspace: CodevalancheWorkspaceSummary) {
    setProjectActionError(null)
    setProjectPendingRename(workspace)
    setProjectRenameValue(workspace.name)
  }

  function handleToggleProjectPin(workspaceId: string) {
    const next = { ...(input.getPinnedProjectIds?.() ?? readCodevalancheStudioProjectPins()) }
    if (next[workspaceId]) delete next[workspaceId]
    else next[workspaceId] = true
    writeCodevalancheStudioProjectPins(next)
    setPinnedProjectIds(next)
  }

  async function handleOpenProjectInExplorer(workspace: CodevalancheWorkspaceSummary) {
    setProjectActionError(null)
    if (!workspace.rootDir) {
      setProjectActionError(studioT("studio.controls.projectMenu.noLocalFolder")) // Lot G — G1 (UI-14)
      return
    }
    // Desktop: the real reveal bridge (shell.showItemInFolder in main).
    // Web: the clipboard fallback with an honest message. Both live in the
    // shared helper so every "Open in Explorer" surface behaves identically.
    const outcome = await revealCodevalancheStudioWorkspaceRoot(workspace.rootDir)
    setProjectActionError(describeCodevalancheStudioWorkspaceRevealOutcome(outcome))
  }

  async function handleRenameProject() {
    const workspace = projectPendingRename
    const nextName = projectRenameValue.trim()
    if (!workspace || isRenamingProject || !hasVisibleCodevalancheWorkspaceName(nextName) || nextName === workspace.name) return

    setIsRenamingProject(true)
    setProjectActionError(null)
    setError?.(null)
    try {
      const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/workspaces/:param", workspace.id), {
        method: "PATCH",
        timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: nextName }),
      })
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; code?: string; error?: string }
      // Lot G — G1 (UI-14 part 2): the reader's sentence, followed by the server's reason when it
      // gave one (a name already taken is something the person can fix).
      // Said once, inside the rename dialog that is still open; the page banner
      // repeated it behind the dimmed dialog (exploratory pass, 20 Oct 2026).
      if (!response.ok || !payload.ok) {
        setProjectActionError(formatCodevalancheStudioProjectRenameFailure(payload, nextName))
        return
      }
      setProjectPendingRename(null)
      router.refresh()
    } catch {
      setProjectActionError(studioT("studio.controls.projectMenu.renameFailed")) // Lot G — G1 (UI-14)
    } finally {
      setIsRenamingProject(false)
    }
  }

  async function handleMarkProjectChatsRead(workspaceId: string) {
    setProjectActionError(null)
    try {
      const response = await requestCodevalancheRoute(`${codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations", workspaceId)}?archived=include`, { timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS })
      const payload = await response.json().catch(() => ({})) as {
        conversations?: Array<{
          id: string
          lastActivityId?: string | null
          lastActivityOrder?: string | null
          readAt?: string | null
        }>
        error?: string
      }
      if (!response.ok || !Array.isArray(payload.conversations)) {
        // Lot G — G1 (UI-14 part 2): the reader's words, then the server's reason when it gave one.
        setProjectActionError(formatCodevalancheStudioFailure("studio.controls.projectMenu.listFailed", readCodevalancheStudioFailureReason(payload.error)))
        return
      }
      const results = await settleCodevalancheStudioProjectChatMutations(payload.conversations
        .filter((conversation) => conversation.lastActivityId && conversation.readAt === null),
        async (conversation) => {
          // A worker can start after a new answer, even for the same run.
          // Bind the PATCH to both fields from the original list.
          const { lastActivityId: id, lastActivityOrder: order } = conversation
          if (typeof id !== "string" || !id || (order !== null && (typeof order !== "string" || !order))) {
            return false
          }
          await mutateConversation({
            workspaceId,
            conversationId: conversation.id,
            body: { read: true, readActivity: { id, order } },
          })
          return true
        })
      if (results.some((result) => result.status === "rejected" || result.value !== true)) {
        setProjectActionError(studioT("studio.controls.projectMenu.markReadFailed"))
        return
      }
      router.refresh()
    } catch {
      setProjectActionError(studioT("studio.controls.projectMenu.markReadFailed")) // Lot G — G1 (UI-11, UI-14)
    }
  }

  /**
   * Lot G — G1 (UI-11 🟡): "Archive chats" asks first, as the project's Remove
   * does. The menu item only names the project (`setProjectPendingArchive`);
   * this runs from the confirmation's Confirm, and nothing is sent before it.
   * A chat that could not be archived is counted and said, and the question
   * stays open so Confirm can try again.
   */
  async function handleArchiveProjectChats() {
    const workspace = projectPendingArchive
    if (!workspace || isArchivingProjectChats) return
    setIsArchivingProjectChats(true)
    setProjectActionError(null)
    try {
      const { failed } = await archiveCodevalancheStudioProjectChats({
        workspaceId: workspace.id,
        listConversations: async (workspaceId) => {
          const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations", workspaceId), { timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS })
          const payload = await response.json().catch(() => ({})) as {
            conversations?: Array<{ id: string }>
            error?: string
          }
          // Lot G — G1 (UI-14 part 2): the catch below says it in the reader's words, with the server's reason.
          if (!response.ok || !Array.isArray(payload.conversations)) throw new CodevalancheStudioServerRefusalError("conversation_list_refused", payload.error)
          return payload.conversations
        },
        archiveConversation: (conversationId) => mutateConversation({
          workspaceId: workspace.id,
          conversationId,
          body: { archived: true },
        }),
      })
      if (failed > 0) setProjectActionError(studioT("studio.controls.projectMenu.archivePartial", { count: failed }))
      else setProjectPendingArchive(null)
      router.refresh()
    } catch (error) {
      setProjectActionError(formatCodevalancheStudioFailure("studio.controls.projectMenu.archiveFailed", readCodevalancheStudioServerReason(error))) // Lot G — G1 (UI-14 part 2)
    } finally {
      setIsArchivingProjectChats(false)
    }
  }

  async function handleRemoveProject(workspaceOverride?: CodevalancheWorkspaceSummary): Promise<boolean> {
    const workspace = workspaceOverride ?? projectPendingRemoval
    if (!workspace || isRemovingProject) return false
    setIsRemovingProject(true)
    setProjectActionError(null)
    try {
      const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/workspaces/:param", workspace.id), {
        method: "DELETE",
        timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
      })
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; code?: string; error?: string }
      if (!response.ok || payload.ok === false) {
        // #94: a running conversation, a file in use or a link refuses the delete; the sentence says which.
        throw new CodevalancheStudioServerRefusalError("project_remove_refused", describeCodevalancheStudioProjectDeleteRefusal(payload)) // Lot G — G1 (Remove dialog)
      }
      const nextWorkspace = orderedWorkspaces.find((candidate) => candidate.id !== workspace.id)
      setProjectPendingRemoval(null)
      // 1.1.36, bug 6: its tabs close at once; with the tab bar, the bar selects the neighbour tab or Home.
      announceCodevalancheStudioWorkspaceRemoved(workspace.id)
      if (readCodevalancheStudioNewBarEnabled()) {
        // The tab bar already moved off the deleted project's tabs.
      } else if (input.activeWorkspaceId !== undefined && workspace.id !== input.activeWorkspaceId) {
        // Another project's row: the open conversation and its draft stay on screen.
      } else if (!nextWorkspace) {
        router.push("/studio")
      } else {
        const knownConversations = conversationsForWorkspace(nextWorkspace.id)
          || await fetchWorkspaceConversationList({
            workspaceId: nextWorkspace.id,
            signal: new AbortController().signal,
          }).catch(() => [])
        const nextConversation = sortConversationsByUpdatedAt(knownConversations)
          .find((conversation) => !conversation.archived)
        router.push(nextConversation
          ? buildStudioConversationHref(nextWorkspace.id, nextConversation.id)
          : `${buildStudioConversationHref(nextWorkspace.id, DRAFT_WORKSPACE_CONVERSATION_ID)}&projectScoped=1`)
      }
      router.refresh()
      return true
    } catch (error) {
      setProjectActionError(formatCodevalancheStudioFailure("studio.controls.confirm.projectRemoveFailed", readCodevalancheStudioServerReason(error))) // Lot G — G1 (Remove dialog)
      return false
    } finally {
      setIsRemovingProject(false)
    }
  }

  return { openProjectRename, handleToggleProjectPin, handleOpenProjectInExplorer, handleRenameProject, handleMarkProjectChatsRead, handleArchiveProjectChats, handleRemoveProject }
}
