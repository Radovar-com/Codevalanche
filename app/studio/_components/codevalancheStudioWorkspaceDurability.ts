import type { WorkspaceDurabilityStatus } from "@/lib/codevalanche/workspace/workspaceMutationJournal.ts"

export type WorkspaceRecovery = {
  retry: () => void
  checking: boolean
  restoreId: string | null
  dismiss: () => void
}

export function buildCodevalancheStudioWorkspaceDurabilityStatus(
  status: WorkspaceDurabilityStatus,
) {
  const journal = status.journal.status === "present" ? status.journal.journal : null
  const files = journal?.files.map((file) => ({
    relativePath: file.relativePath,
    action: file.action,
  })) ?? []

  const unavailable = status.rustRecovery.failed.length > 0
  return {
    interruptedMutation: unavailable || status.interruptedMutation,
    journalStatus: unavailable ? "unavailable" as const : status.journal.status,
    runId: journal?.runId ?? null,
    files,
    fileCount: files.length,
  }
}
