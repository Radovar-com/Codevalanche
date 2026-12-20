import type { CodevalancheWorkspaceSnapshotConflictAuthority } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"

export type SnapshotRestoreConflictPayload = {
  code: "snapshot_restore_conflicts_unreviewed" | "snapshot_restore_conflict_authority_stale"
  reason: string
  reviewedConflictAuthority: CodevalancheWorkspaceSnapshotConflictAuthority
}

export function buildSnapshotConflictReviewAction(input: {
  conflict: Pick<SnapshotRestoreConflictPayload, "reason" | "reviewedConflictAuthority">
  retry: (authority: CodevalancheWorkspaceSnapshotConflictAuthority) => Promise<void>
}) {
  const authority = input.conflict.reviewedConflictAuthority
  const changedPaths = authority.conflicts.map((conflict) => conflict.path)
  const changedFileSummary = changedPaths.length > 0
    ? ` ${studioT("studio.undo.snapshotConflictFiles", { files: changedPaths.join(", ") })}`
    : ""

  return {
    message: `${studioT("studio.undo.snapshotConflict")}${changedFileSummary}`,
    actionLabel: studioT("studio.remaining.restoreAnyway"),
    onConfirm: () => input.retry(authority),
  }
}
