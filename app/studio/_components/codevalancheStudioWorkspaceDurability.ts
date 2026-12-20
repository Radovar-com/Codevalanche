import type { WorkspaceDurabilityStatus } from "@/lib/codevalanche/workspace/workspaceMutationJournal.ts"

export type CodevalancheStudioWorkspaceDurabilityStatus = {
  interruptedMutation: boolean
  journalStatus: WorkspaceDurabilityStatus["journal"]["status"]
  runId: string | null
  files: Array<{
    relativePath: string
    action: "write" | "delete"
  }>
  fileCount: number
}

export function buildCodevalancheStudioWorkspaceDurabilityStatus(
  status: WorkspaceDurabilityStatus,
): CodevalancheStudioWorkspaceDurabilityStatus {
  const journal = status.journal.status === "present" ? status.journal.journal : null
  const files = journal?.files.map((file) => ({
    relativePath: file.relativePath,
    action: file.action,
  })) ?? []

  return {
    interruptedMutation: status.interruptedMutation,
    journalStatus: status.journal.status,
    runId: journal?.runId ?? null,
    files,
    fileCount: files.length,
  }
}
