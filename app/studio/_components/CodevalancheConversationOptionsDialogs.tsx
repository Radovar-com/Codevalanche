import { translateCodevalancheStudio as studioT, type CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { Dispatch, SetStateAction } from "react"
import { CodevalancheStudioDisplayMessageText } from "./CodevalancheStudioFailureText"

import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"

/** The conversation routes' title limit (`z.string().min(1).max(120)`). */
const CODEVALANCHE_CONVERSATION_TITLE_MAX_CHARS = 120

export function CodevalancheConversationOptionsDialogs(input: {
  editingConversation: CodevalancheWorkspaceConversationSummary | null
  setEditingConversation: Dispatch<SetStateAction<CodevalancheWorkspaceConversationSummary | null>>
  draftTitle: string
  setDraftTitle: Dispatch<SetStateAction<string>>
  /** #208: why the rename did not go through; the dialog stays open with the typed name. */
  renameError?: CodevalancheStudioDisplayMessage | null
  archiveConversation: CodevalancheWorkspaceConversationSummary | null
  setArchiveConversation: Dispatch<SetStateAction<CodevalancheWorkspaceConversationSummary | null>>
  archiveError: string | null
  setArchiveError: Dispatch<SetStateAction<string | null>>
  deleteConversation: CodevalancheWorkspaceConversationSummary | null
  setDeleteConversation: Dispatch<SetStateAction<CodevalancheWorkspaceConversationSummary | null>>
  deleteError: string | null
  setDeleteError: Dispatch<SetStateAction<string | null>>
  isMutating: boolean
  onRenameCloseAutoFocus?: (event: Event) => void
  onRename: () => void
  onArchive: () => void
  onDelete: () => void
  /** Running, queued or waiting for an approval: deleting it stops it (Maintainer, 13 Nov 2026). */
  stillWorking?: boolean
}) {
  return (
    <>
      <Dialog open={input.editingConversation !== null} onOpenChange={(open) => {
        if (!open) input.setEditingConversation(null)
      }}>
        <DialogContent onCloseAutoFocus={input.onRenameCloseAutoFocus} closeLabel={studioT("studio.core.close")} className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{studioT("studio.remaining.renameConversation")}</DialogTitle>
            <DialogDescription>{studioT("studio.remaining.giveThisConversationAClearNameForTheCurrentWorkspace")}</DialogDescription>
          </DialogHeader>
          <Input
            aria-label={studioT("studio.remaining.renameConversation")}
            value={input.draftTitle}
            onChange={(event) => input.setDraftTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                input.onRename()
              }
            }}
            autoFocus
            // The server takes 120 characters; past that it answered "too_big"
            // and the dialog said "Try again", which could never work.
            maxLength={CODEVALANCHE_CONVERSATION_TITLE_MAX_CHARS}
            aria-invalid={input.renameError ? true : undefined}
          />
          {input.renameError ? (
            <div role="alert" data-testid="rename-conversation-error" className="text-sm text-[var(--cv-danger)]">
              <CodevalancheStudioDisplayMessageText message={input.renameError} />
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="secondary" onClick={() => input.setEditingConversation(null)} disabled={input.isMutating}>{studioT("studio.core.cancel")}</Button>
            <Button onClick={input.onRename} disabled={input.isMutating || input.draftTitle.trim().length === 0}>{studioT("studio.core.save")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={input.archiveConversation !== null}
        onOpenChange={(open) => {
          if (!open) {
            input.setArchiveConversation(null)
            input.setArchiveError(null)
          }
        }}
        // Lot G — G1 (Remove dialog): the reader's words, not lib/ui/copy's English.
        title={studioT("studio.controls.confirm.archiveChatTitle")}
        objectName={input.archiveConversation?.title}
        description={studioT("studio.controls.confirm.archiveChatDescription")}
        confirmLabel={studioT("studio.controls.confirm.archive")}
        pendingLabel={studioT("studio.controls.projectMenu.archiving")}
        cancelLabel={studioT("studio.core.cancel")}
        isPending={input.isMutating}
        error={input.archiveError}
        onConfirm={input.onArchive}
        testId="archive-conversation-confirm-dialog"
      />
      <ConfirmDialog
        open={input.deleteConversation !== null}
        onOpenChange={(open) => {
          if (!open) {
            input.setDeleteConversation(null)
            input.setDeleteError(null)
          }
        }}
        // Lot G — G1 (Remove dialog)
        title={studioT("studio.controls.confirm.deleteChatTitle")}
        objectName={input.deleteConversation?.title}
        // Delete is permanent (Maintainer, 13 Nov 2026): it says so, and warns first when the agent is still working.
        description={input.stillWorking ? <>{studioT("studio.controls.confirm.deleteChatStillWorking")} {studioT("studio.controls.confirm.deleteChatDescription")}</> : studioT("studio.controls.confirm.deleteChatDescription")}
        confirmLabel={studioT("studio.core.delete")}
        pendingLabel={studioT("studio.files.deleting")}
        cancelLabel={studioT("studio.core.cancel")}
        isPending={input.isMutating}
        error={input.deleteError}
        onConfirm={input.onDelete}
        testId="delete-conversation-confirm-dialog"
      />
    </>
  )
}
