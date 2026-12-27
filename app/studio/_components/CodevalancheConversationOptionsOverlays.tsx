"use client"

import type { Dispatch, SetStateAction } from "react"
import { Banner } from "@/components/ui/banner"
import type { CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import { VisualPicker } from "./CodevalancheStudioVisualPicker"
import { CodevalancheConversationOptionsDialogs } from "./CodevalancheConversationOptionsDialogs"

export function CodevalancheConversationOptionsOverlays(input: {
  workspaceId: string
  workspace: CodevalancheWorkspaceSummary
  conversationId: string
  importSyncMessage: string | null
  /** Only beside the open conversation's title: a row's menu has no background picker. */
  visualOpen?: boolean
  setVisualOpen?: Dispatch<SetStateAction<boolean>>
  onRenameCloseAutoFocus?: (event: Event) => void
  editingConversation: CodevalancheWorkspaceConversationSummary | null
  setEditingConversation: Dispatch<SetStateAction<CodevalancheWorkspaceConversationSummary | null>>
  draftTitle: string
  setDraftTitle: Dispatch<SetStateAction<string>>
  renameError: CodevalancheStudioDisplayMessage | null
  archiveConversation: CodevalancheWorkspaceConversationSummary | null
  setArchiveConversation: Dispatch<SetStateAction<CodevalancheWorkspaceConversationSummary | null>>
  archiveError: string | null
  setArchiveError: Dispatch<SetStateAction<string | null>>
  deleteConversation: CodevalancheWorkspaceConversationSummary | null
  setDeleteConversation: Dispatch<SetStateAction<CodevalancheWorkspaceConversationSummary | null>>
  deleteError: string | null
  setDeleteError: Dispatch<SetStateAction<string | null>>
  isMutating: boolean
  onRename: () => void
  onArchive: () => void
  onDelete: () => void
  stillWorking?: boolean
}) {
  return (
    <>
      {input.importSyncMessage ? (
        <Banner tone="info" className="mt-1">
          {input.importSyncMessage}
        </Banner>
      ) : null}
      {input.visualOpen && input.setVisualOpen ? (
        <VisualPicker
          open
          onOpenChange={input.setVisualOpen}
          workspaceId={input.workspaceId}
          conversationId={input.conversationId}
          group="conversations"
          canInherit={input.workspace.reservedRole !== "projectless_task" && input.workspace.reservedRole !== "tasks_home"}
        />
      ) : null}
      <CodevalancheConversationOptionsDialogs
        onRenameCloseAutoFocus={input.onRenameCloseAutoFocus}
        editingConversation={input.editingConversation}
        setEditingConversation={input.setEditingConversation}
        draftTitle={input.draftTitle}
        setDraftTitle={input.setDraftTitle}
        renameError={input.renameError}
        archiveConversation={input.archiveConversation}
        setArchiveConversation={input.setArchiveConversation}
        archiveError={input.archiveError}
        setArchiveError={input.setArchiveError}
        deleteConversation={input.deleteConversation}
        setDeleteConversation={input.setDeleteConversation}
        deleteError={input.deleteError}
        setDeleteError={input.setDeleteError}
        isMutating={input.isMutating}
        onRename={input.onRename}
        onArchive={input.onArchive}
        onDelete={input.onDelete}
        stillWorking={input.stillWorking}
      />
    </>
  )
}
