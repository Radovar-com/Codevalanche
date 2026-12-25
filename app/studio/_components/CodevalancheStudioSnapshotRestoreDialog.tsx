"use client"

import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { createCodevalancheStudioRequestError } from "./codevalancheStudioFailureMessage.ts"
import type { CodevalancheStudioSnapshotRestoreReview, SnapshotRestoreFailure } from "./useCodevalancheStudioWorkspaceSnapshotRestore"

export function CodevalancheStudioSnapshotRestoreDialog(input: {
  review: CodevalancheStudioSnapshotRestoreReview | null
  isRestoring: boolean
  error: SnapshotRestoreFailure | null
  onConfirm: () => void
  onCancel: () => void
}) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const review = input.review
  const error = input.error
  const sentence = error ? studioT(error.key) : null
  return (
    <ConfirmDialog
      open={Boolean(review)}
      onOpenChange={(open) => { if (!open) input.onCancel() }}
      title={studioT("studio.snapshot.restoreTitle")}
      objectName={review ? `${review.workspaceName} · ${review.snapshotId}` : undefined}
      description={review ? (
        <span>
          {studioT("studio.snapshot.restoreDescription")}
          <span className="mt-3 block max-h-60 overflow-auto rounded-md bg-[var(--cv-surface-raised)] p-3 font-mono text-xs">
            {review.authority.conflicts.map((file) => <span key={file.path} className="block break-all">{file.path}</span>)}
          </span>
          {error?.fileChecks?.length ? (
            <span className="mt-2 block max-h-40 overflow-auto text-xs">
              {error.fileChecks.map(file => (
                <span key={file.path} className="block break-all" data-file-verified={file.verified}>
                  {studioT(file.verified ? "studio.controls.changes.statusVerified" : "studio.controls.changes.statusNeedsReview")}
                  {" · "}<span className="font-mono">{file.path}</span>
                </span>
              ))}
            </span>
          ) : null}
        </span>
      ) : undefined}
      confirmLabel={studioT("studio.snapshot.restoreConfirm")}
      pendingLabel={studioT("studio.snapshot.restoring")}
      isPending={input.isRestoring}
      error={error?.refusal && sentence
        ? createCodevalancheStudioRequestError(error.refusal, sentence, studioT).message
        : sentence}
      onConfirm={input.onConfirm}
      testId="codevalanche-snapshot-restore-review"
    />
  )
}
