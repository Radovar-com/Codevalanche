import type {
  CodevalancheWorkspaceActivityLedgerEntry,
  CodevalancheWorkspaceActivityLedgerReport,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"

export type CodevalancheStudioPinnedActivitySection = {
  id: "outputs" | "background_processes" | "sources"
  label: string
  entries: CodevalancheWorkspaceActivityLedgerEntry[]
}

export function buildCodevalancheStudioPinnedActivitySections(
  report: CodevalancheWorkspaceActivityLedgerReport | null,
  limitPerSection = 3,
): CodevalancheStudioPinnedActivitySection[] {
  const entries = report?.entries || []
  const take = (kinds: CodevalancheWorkspaceActivityLedgerEntry["kind"][]) =>
    entries.filter((entry) => kinds.includes(entry.kind)).slice(0, limitPerSection)

  return [
    {
      id: "outputs",
      label: "Outputs",
      entries: take(["current_evidence", "agent_run"]),
    },
    {
      id: "background_processes",
      label: "Background processes",
      entries: take(["tool_call"]),
    },
    {
      id: "sources",
      label: "Sources",
      entries: take(["workspace_activity"]),
    },
  ]
}
