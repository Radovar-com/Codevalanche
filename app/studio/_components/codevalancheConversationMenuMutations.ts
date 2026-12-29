import { readForkedProjectChat } from "../../../lib/generated/contracts/workspace-routes/project-reads.ts"
import type { Dispatch, SetStateAction } from "react"
import type { useRouter } from "next/navigation"
import { createCodevalancheStudioRequestError, presentCodevalancheStudioFailure } from "./codevalancheStudioFailureMessage.ts"
import { mayLeaveStudioConversation } from "./codevalancheStudioLeaveConversation.ts"
import {
  translateCodevalancheStudio as studioT,
  type CodevalancheStudioDisplayMessage,
} from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import {
  buildStudioConversationHref,
  mutateConversation,
} from "@/app/studio/_components/codevalancheStudioConversationData"
import {
  describeCodevalancheStudioWorkspaceRevealOutcome,
  revealCodevalancheStudioWorkspaceRoot,
} from "@/app/studio/_components/codevalancheStudioFileExternalActions"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheForkWorkspaceConversationRequest } from "@/lib/generated/contracts/workspace-routes/index.ts"

/**
 * "Open in Explorer" for a conversation's project, shared by the dropdown and
 * context-menu variants so the two can never drift apart again.
 */
export async function revealConversationWorkspaceFolder(
  workspace: CodevalancheWorkspaceSummary,
): Promise<string | null> {
  if (!workspace.rootDir) {
    return studioT("studio.controls.projectMenu.noLocalFolder")
  }
  const outcome = await revealCodevalancheStudioWorkspaceRoot(workspace.rootDir)
  return describeCodevalancheStudioWorkspaceRevealOutcome(outcome)
}

export async function renameConversationWithFeedback(input: {
  workspaceId: string
  editingConversation: CodevalancheWorkspaceConversationSummary | null
  draftTitle: string
  previewOnRename?: (title: string) => void
  projectOnRenamed?: (title: string) => void
  setIsMutating: Dispatch<SetStateAction<boolean>>
  setRenameError: Dispatch<SetStateAction<CodevalancheStudioDisplayMessage | null>>
  setEditingConversation: Dispatch<SetStateAction<CodevalancheWorkspaceConversationSummary | null>>
  router: ReturnType<typeof useRouter>
}) {
  if (!input.editingConversation) return
  const title = input.draftTitle.trim()
  if (!title) return
  if (input.previewOnRename) {
    input.previewOnRename(title)
    input.setEditingConversation(null)
    return
  }
  input.setIsMutating(true)
  input.setRenameError(null)
  try {
    await mutateConversation({
      workspaceId: input.workspaceId,
      conversationId: input.editingConversation.id,
      body: { title },
    })
    input.projectOnRenamed?.(title)
    input.setEditingConversation(null)
    input.router.refresh()
  } catch (error) {
    input.setRenameError(presentCodevalancheStudioFailure(error, studioT("studio.conversation.renameFailed"), { replaceOwnSentence: true }))
  } finally {
    input.setIsMutating(false)
  }
}

export async function toggleConversationPinWithFeedback(input: {
  workspaceId: string
  conversation: CodevalancheWorkspaceConversationSummary
  isPinned: boolean
  isPreview: boolean
  onPinRequest?: (pinned: boolean) => Promise<void>
  onPinnedChange?: (pinned: boolean) => void
  setOptimisticPinned: Dispatch<SetStateAction<boolean | null>>
  setActionError: (message: CodevalancheStudioDisplayMessage | null) => void
  router: ReturnType<typeof useRouter>
}) {
  if (input.onPinRequest) return input.onPinRequest(!input.isPinned)
  const nextPinned = !input.isPinned
  input.setOptimisticPinned(nextPinned)
  input.onPinnedChange?.(nextPinned)
  if (input.isPreview) return
  input.setActionError(null)
  try {
    await mutateConversation({
      workspaceId: input.workspaceId,
      conversationId: input.conversation.id,
      body: { pinned: nextPinned },
    })
    input.router.refresh()
  } catch (error) {
    input.setOptimisticPinned(null)
    input.onPinnedChange?.(input.conversation.pinned)
    input.setActionError(presentCodevalancheStudioFailure(error, studioT("studio.conversation.pinFailed"), { replaceOwnSentence: true }))
  }
}

export async function toggleConversationReadWithFeedback(input: {
  workspaceId: string
  conversation: CodevalancheWorkspaceConversationSummary
  canToggleRead: boolean
  isUnread: boolean
  isPreview: boolean
  onReadAtChange?: (readAt: string | null) => void
  setOptimisticReadAt: Dispatch<SetStateAction<string | null | undefined>>
  setActionError: (message: CodevalancheStudioDisplayMessage | null) => void
  router: ReturnType<typeof useRouter>
}) {
  if (!input.canToggleRead) return
  const nextRead = input.isUnread
  const nextReadAt = nextRead ? new Date().toISOString() : null
  input.setOptimisticReadAt(nextReadAt)
  input.onReadAtChange?.(nextReadAt)
  if (input.isPreview) return
  input.setActionError(null)
  try {
    await mutateConversation({
      workspaceId: input.workspaceId,
      conversationId: input.conversation.id,
      body: {
        read: nextRead,
        ...(nextRead ? { readActivity: { id: input.conversation.lastActivityId, order: input.conversation.lastActivityOrder } } : {}),
      },
    })
    input.router.refresh()
  } catch (error) {
    input.setOptimisticReadAt(undefined)
    input.onReadAtChange?.(input.conversation.readAt)
    input.setActionError(presentCodevalancheStudioFailure(error, studioT("studio.conversation.readStateFailed"), { replaceOwnSentence: true }))
  }
}

export async function forkConversationWithFeedback(input: {
  workspaceId: string
  conversation: CodevalancheWorkspaceConversationSummary
  setIsMutating: Dispatch<SetStateAction<boolean>>
  setActionError: (message: CodevalancheStudioDisplayMessage | null) => void
  router: ReturnType<typeof useRouter>
}) {
  if (!mayLeaveStudioConversation()) return
  input.setIsMutating(true)
  input.setActionError(null)
  try {
    const { path, method } = codevalancheForkWorkspaceConversationRequest(input.workspaceId, input.conversation.id)
    const response = await requestCodevalancheRoute(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: studioT("studio.conversation.forkTitle", { title: input.conversation.title }) }),
    })
    const payload = await readForkedProjectChat(response, input.workspaceId, input.conversation.id)
    if (!payload.ok) {
      throw createCodevalancheStudioRequestError(payload, studioT("studio.conversation.forkFailed"))
    }
    input.router.push(buildStudioConversationHref(input.workspaceId, payload.conversation.id))
  } catch (error) {
    input.setActionError(presentCodevalancheStudioFailure(error, studioT("studio.conversation.forkFailed")))
  } finally {
    input.setIsMutating(false)
  }
}

export async function syncConversationFromSource(input: {
  workspaceId: string
  sync: () => Promise<{ outcome: string; forkedConversationId?: string | null } | null>
  router: ReturnType<typeof useRouter>
}) {
  const result = await input.sync()
  if (!result) return
  if (result.outcome === "fast_forwarded") {
    input.router.refresh()
    return
  }
  if (result.outcome === "forked" && result.forkedConversationId && mayLeaveStudioConversation()) {
    input.router.push(buildStudioConversationHref(input.workspaceId, result.forkedConversationId))
  }
}
