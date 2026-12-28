import type { GithubImportView } from "../../../lib/generated/contracts/github-import.ts"
import { readCreatedProject, readProjectChatRename } from "../../../lib/generated/contracts/workspace-routes/project-reads.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { createCodevalancheStudioWorkspaceOnce } from "./codevalancheStudioWorkspaceCreateOnce.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { createCodevalancheStudioRequestError, presentCodevalancheStudioFailure } from "./codevalancheStudioFailureMessage.ts" // #155 (b), #191
import { CodevalancheReadableError } from "../../../lib/agent/codevalancheUserFacingFailure.ts"
import { useRouter } from "next/navigation"
import { useEffect, useState, type Dispatch, type RefObject, type SetStateAction } from "react"
import { clearStudioComposerDraftState } from "./containers/studioComposerDraftContinuityActions.ts"
import { dispatchCodevalancheStudioNewChatRequested } from "./codevalancheStudioNewChatEvent.ts"
import { mayLeaveStudioConversation } from "./codevalancheStudioLeaveConversation.ts"
import { followCodevalancheStudioRequestLink } from "./codevalancheStudioRequestAnchor.ts"
import { closeCodevalancheStudioHomeBoard, openCodevalancheStudioBoardProject } from "./codevalancheStudioHomeBoardsStore.ts"
import type { CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import {
  pickCodevalancheDesktopGithubImportFolderFromGlobal,
  pickCodevalancheDesktopWorkspaceFolderFromGlobal,
  normalizeWorkspacePathForComparison,
} from "@/lib/desktop/codevalancheDesktopModeClient"
import { codevalancheWorkspaceNameFromFolder } from "../../../lib/codevalanche/workspace/workspaceFolderName.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheStudioShellProps } from "./codevalancheStudioShellProps"
import { useStudioConversationResourceOwner } from "./useStudioConversationResourceOwner"
import {
  readCodevalancheStudioSidebarOrganizerState,
  resolveTasksHomeWorkspace,
} from "./codevalancheStudioSidebarOrganizerModel"
import { fetchWorkspaceConversationList, sortConversationsByUpdatedAt } from "./codevalancheStudioConversationData"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

type Workspace = NonNullable<CodevalancheStudioShellProps["selected"]>["workspace"]
export type PendingWorkspaceNavigation = {
  workspaceId: string
  workspaceName: string
  conversationId: string
  conversationTitle: string
} | null
type ConversationOwner = ReturnType<typeof useStudioConversationResourceOwner>

type Input = {
  isOpeningLocalWorkspaceFolder: boolean
  setIsOpeningLocalWorkspaceFolder: Dispatch<SetStateAction<boolean>>
  isImportingGithubProject: boolean
  setIsImportingGithubProject: Dispatch<SetStateAction<boolean>>
  setError: Dispatch<SetStateAction<CodevalancheStudioDisplayMessage | null>>
  studioStateRef: RefObject<{
    selectedWorkspace: Workspace | null
    selectedConversationId: string
    conversationSummaries: CodevalancheWorkspaceConversationSummary[]
    workspaces: CodevalancheStudioShellProps["workspaces"]
  }>
  setPendingWorkspaceNavigation: Dispatch<SetStateAction<PendingWorkspaceNavigation>>
  setPendingConversationNavigation: ConversationOwner["setPendingConversationNavigation"]
  router: ReturnType<typeof useRouter>
  selectedWorkspace: Workspace | null
  selectedConversation: CodevalancheWorkspaceConversationSummary | null
  isSavingConversationTitle: boolean
  conversationTitleDraft: string
  setConversationTitleDraft: Dispatch<SetStateAction<string>>
  setIsEditingConversationTitle: Dispatch<SetStateAction<boolean>>
  setIsSavingConversationTitle: Dispatch<SetStateAction<boolean>>
  composerDraftStorageSubject: Parameters<typeof clearStudioComposerDraftState>[0]
}

// Previous/next chat (Ctrl+Shift+[ / ]) walks the chats the list shows: archived and deleted ones are skipped, and
// from a new draft (not in the list) "next" starts at the first chat and "previous" at the last.
// DRUM-ZI 28 Nov 2026 ("mai multe conversații"): it walks them in the order the sidebar SHOWS them (`shownOrder`:
// pinned first, the groups, side chats under their source), as the reference app does. It used to walk the
// project's stored order, so Ctrl+Shift+] jumped over the card right under the open one, onto cards waiting
// behind "Closed" and onto the Coordinator's chat, which the sidebar does not show at all.
export function pickCodevalancheStudioAdjacentConversation(
  summaries: readonly CodevalancheWorkspaceConversationSummary[], currentId: string, direction: "prev" | "next",
  shownOrder: readonly string[] = [],
): CodevalancheWorkspaceConversationSummary | null {
  const reachable = summaries.filter(conversation => !conversation.archived && !conversation.deletedAt)
  const byId = new Map(reachable.map(conversation => [conversation.id, conversation]))
  const shown = [...new Set(shownOrder)].flatMap(id => byId.get(id) ?? [])
  const live = shown.length > 0 ? shown : reachable.filter(conversation => !conversation.coordinatorIntent)
  if (live.length === 0) return null
  const index = live.findIndex(conversation => conversation.id === currentId)
  if (index === -1) return direction === "next" ? live[0] : live[live.length - 1]
  if (live.length === 1) return null
  return live[(index + (direction === "next" ? 1 : -1) + live.length) % live.length]
}

/** The conversations of `workspaceId` the sidebar shows, top to bottom, read from its rows' links. */
function readCodevalancheStudioSidebarShownOrder(
  rows: Iterable<{ id: string; href: string | null }>, workspaceId: string,
): string[] {
  const ids: string[] = []
  for (const row of rows) {
    if (!row.id || !row.href) continue
    const query = row.href.includes("?") ? row.href.slice(row.href.indexOf("?") + 1) : ""
    if (new URLSearchParams(query).get("workspaceId") === workspaceId && !ids.includes(row.id)) ids.push(row.id)
  }
  return ids
}

function readShownSidebarRows(): { id: string; href: string | null }[] {
  if (typeof document === "undefined") return []
  return [...document.querySelectorAll<HTMLElement>("[data-codevalanche-sidebar-row]")]
    .map(row => ({ id: row.getAttribute("data-codevalanche-sidebar-row") ?? "", href: row.getAttribute("href") }))
}

export function createCodevalancheStudioShellActions(input: Input) {
  const {
    isOpeningLocalWorkspaceFolder, setIsOpeningLocalWorkspaceFolder,
    isImportingGithubProject, setIsImportingGithubProject, setError,
    studioStateRef, setPendingWorkspaceNavigation, setPendingConversationNavigation,
    router, selectedWorkspace, selectedConversation, isSavingConversationTitle,
    conversationTitleDraft, setConversationTitleDraft, setIsEditingConversationTitle,
    setIsSavingConversationTitle,
  } = input
  async function handleOpenFolderFromMenu() {
    // Asked before the folder is chosen: a "no" after it would leave an empty project behind.
    if (isOpeningLocalWorkspaceFolder || !mayLeaveStudioConversation()) return
    setError(null)
    setIsOpeningLocalWorkspaceFolder(true)
    try {
      const result = await pickCodevalancheDesktopWorkspaceFolderFromGlobal()
      if (result.canceled) return
      if (!result.ok || !result.path) {
        throw createCodevalancheStudioRequestError(result, studioT("studio.shell.openFolderFailed"))
      }

      const targetPath = normalizeWorkspacePathForComparison(result.path)
      const existing = studioStateRef.current.workspaces.find((w) => {
        const wPath = normalizeWorkspacePathForComparison(w.rootDir)
        return wPath === targetPath
      })

      if (existing) {
        openCodevalancheStudioBoardProject(existing.id)
        setPendingWorkspaceNavigation({
          workspaceId: existing.id,
          workspaceName: existing.name,
          conversationId: DRAFT_WORKSPACE_CONVERSATION_ID,
          conversationTitle: studioT("studio.core.newConversation"),
        })
        router.push(`/studio?workspaceId=${encodeURIComponent(existing.id)}&conversationId=${encodeURIComponent(DRAFT_WORKSPACE_CONVERSATION_ID)}`)
        router.refresh()
        return
      }

      const workspaceName = codevalancheWorkspaceNameFromFolder(result.path) || studioT("studio.onboarding.project.defaultWorkspaceName")

      const response = await createCodevalancheStudioWorkspaceOnce({
        name: workspaceName,
        templateId: "general_code_project",
        fidelityMode: "close",
        primarySource: "src_prompt",
        brief: "",
        rootDir: result.path,
      })
      const payload = await readCreatedProject(response)
      if (!payload.ok) {
        throw createCodevalancheStudioRequestError(payload, studioT("studio.shell.createWorkspaceFailed"))
      }
      const createdWorkspaceId = payload.workspace.id
      openCodevalancheStudioBoardProject(createdWorkspaceId)
      setPendingWorkspaceNavigation({
        workspaceId: createdWorkspaceId,
        workspaceName,
        conversationId: DRAFT_WORKSPACE_CONVERSATION_ID,
        conversationTitle: studioT("studio.core.newConversation"),
      })
      router.push(`/studio?workspaceId=${encodeURIComponent(createdWorkspaceId)}&conversationId=${encodeURIComponent(DRAFT_WORKSPACE_CONVERSATION_ID)}`)
      router.refresh()
    } catch (openFolderError) {
      setError(presentCodevalancheStudioFailure(openFolderError, studioT("studio.shell.openFolderFailed")))
    } finally {
      setIsOpeningLocalWorkspaceFolder(false)
    }
  }

  async function handleGithubProjectImport(source: string) {
    if (isImportingGithubProject || !mayLeaveStudioConversation()) return
    setError(null)
    setIsImportingGithubProject(true)
    try {
      const result = await pickCodevalancheDesktopGithubImportFolderFromGlobal()
      if (result.canceled) return
      if (!result.ok || !result.path || !result.pickerProof) {
        throw createCodevalancheStudioRequestError(result, studioT("studio.shell.chooseCloneFolderFailed"))
      }
      const startRequestId = globalThis.crypto?.randomUUID?.()
      if (!startRequestId) throw new CodevalancheReadableError(studioT("studio.shell.importRequestIdFailed"))
      const response = await fetch(codevalancheRoutePath("/api/codevalanche/workspaces/import-github"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-codevalanche-desktop-workspace-picker-proof": result.pickerProof,
        },
        body: JSON.stringify({
          source,
          destinationParent: result.path,
          startRequestId,
        }),
      })
      const payload = await readCreatedProject(response) satisfies GithubImportView
      if (!payload.ok) {
        throw createCodevalancheStudioRequestError(payload, studioT("studio.shell.cloneFailed"))
      }
      const workspaceId = payload.workspace.id
      setPendingWorkspaceNavigation({
        workspaceId,
        workspaceName: payload.workspace.name || "GitHub project",
        conversationId: DRAFT_WORKSPACE_CONVERSATION_ID,
        conversationTitle: studioT("studio.core.newConversation"),
      })
      router.push(`/studio?workspaceId=${encodeURIComponent(workspaceId)}&conversationId=${encodeURIComponent(DRAFT_WORKSPACE_CONVERSATION_ID)}`)
      router.refresh()
    } catch (importError) {
      setError(presentCodevalancheStudioFailure(importError, studioT("studio.shell.cloneFailed")))
    } finally {
      setIsImportingGithubProject(false)
    }
  }

  /** New conversation, from the menu, its shortcut, the palette or the tray. */
  function startNewConversation() {
    const workspaceId = studioStateRef.current.selectedWorkspace?.id
    if (!workspaceId || !mayLeaveStudioConversation()) return
    closeCodevalancheStudioHomeBoard()
    clearStudioComposerDraftState(input.composerDraftStorageSubject, workspaceId, DRAFT_WORKSPACE_CONVERSATION_ID)
    dispatchCodevalancheStudioNewChatRequested(workspaceId)
    router.push(`/studio?workspaceId=${encodeURIComponent(workspaceId)}&conversationId=${encodeURIComponent(DRAFT_WORKSPACE_CONVERSATION_ID)}`)
  }

  /** Back and Forward, from the menu or its shortcut: they usually land in another conversation. */
  function moveThroughHistory(direction: "back" | "forward") {
    if (mayLeaveStudioConversation()) router[direction]()
  }

  /** A link from a notification or the tray. */
  function openDesktopLink(href: string) {
    const target = new URL(href, window.location.origin).searchParams
    const { selectedWorkspace: open, selectedConversationId } = studioStateRef.current
    const shown = target.get("workspaceId") === open?.id && target.get("conversationId") === selectedConversationId
    if (!shown && !mayLeaveStudioConversation()) return
    router.push(href)
    // The link shows its question also when its conversation is already on screen (no new page, no hash event).
    followCodevalancheStudioRequestLink(href)
  }

  function navigateConversation(direction: "prev" | "next") {
    const currentWorkspace = studioStateRef.current.selectedWorkspace
    const target = pickCodevalancheStudioAdjacentConversation(
      studioStateRef.current.conversationSummaries, studioStateRef.current.selectedConversationId, direction,
      currentWorkspace ? readCodevalancheStudioSidebarShownOrder(readShownSidebarRows(), currentWorkspace.id) : [])
    if (!target || !currentWorkspace || !mayLeaveStudioConversation()) return
    // The next/previous chat is shown, not hidden under a board that still covers the conversation.
    closeCodevalancheStudioHomeBoard()
    setPendingConversationNavigation({ workspaceId: currentWorkspace.id, conversationId: target.id, title: target.title })
    router.push(`/studio?workspaceId=${encodeURIComponent(currentWorkspace.id)}&conversationId=${encodeURIComponent(target.id)}`)
  }

  async function saveConversationTitle(nextTitleRaw?: string) {
    if (!selectedWorkspace || !selectedConversation || isSavingConversationTitle) return
    const nextTitle = (nextTitleRaw ?? conversationTitleDraft).trim()
    if (!nextTitle) {
      setConversationTitleDraft(selectedConversation.title)
      setIsEditingConversationTitle(false)
      return
    }
    if (nextTitle === selectedConversation.title) {
      setConversationTitleDraft(selectedConversation.title)
      setIsEditingConversationTitle(false)
      return
    }

    setIsSavingConversationTitle(true)
    try {
      const response = await requestCodevalancheRoute(
        codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations/:param", selectedWorkspace.id, selectedConversation.id),
        {
          method: "PATCH",
          timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: nextTitle }),
        },
      )
      const payload = await readProjectChatRename(response, selectedWorkspace.id, selectedConversation.id, nextTitle)
      if (!payload.ok) {
        throw createCodevalancheStudioRequestError(payload, studioT("studio.shell.renameFailed"))
      }
      setConversationTitleDraft(payload.title)
      setIsEditingConversationTitle(false)
      router.refresh()
    } catch (error) {
      setError(presentCodevalancheStudioFailure(error, studioT("studio.shell.renameFailed")))
    } finally {
      setIsSavingConversationTitle(false)
    }
  }

  return { handleOpenFolderFromMenu, handleGithubProjectImport, startNewConversation, moveThroughHistory, openDesktopLink, navigateConversation, saveConversationTitle }
}

export function useCodevalancheStudioStartScreenRail(input: {
  selectedWorkspace: Workspace | null
  workspaces: CodevalancheStudioShellProps["workspaces"]
}) {
  const [rememberedTasksHomeWorkspaceId, setRememberedTasksHomeWorkspaceId] = useState<string | null>(null)
  const [startRailConversations, setStartRailConversations] = useState<CodevalancheWorkspaceConversationSummary[]>([])
  const startRailWorkspace = input.selectedWorkspace
    ? null
    : resolveTasksHomeWorkspace(input.workspaces, rememberedTasksHomeWorkspaceId)

  useEffect(() => {
    setRememberedTasksHomeWorkspaceId(
      readCodevalancheStudioSidebarOrganizerState(window.localStorage).tasksHomeWorkspaceId,
    )
  }, [])

  useEffect(() => {
    const workspaceId = startRailWorkspace?.id
    if (!workspaceId) return
    const controller = new AbortController()
    void (async () => {
      try {
        const conversations = await fetchWorkspaceConversationList({ workspaceId, signal: controller.signal })
        setStartRailConversations(
          sortConversationsByUpdatedAt(conversations.filter((conversation) => !conversation.archived)),
        )
      } catch (error) {
        void error
      }
    })()
    return () => controller.abort()
  }, [startRailWorkspace?.id])

  return {
    rememberedTasksHomeWorkspaceId,
    setRememberedTasksHomeWorkspaceId,
    startRailWorkspace,
    startRailConversations,
  }
}
