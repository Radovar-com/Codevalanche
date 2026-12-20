const RETIRED_WORKSPACE_AGENT_TOOL_NAMES = [
  "repair_changed_files",
  "repair_runtime_issues",
] as const

type RetiredWorkspaceAgentToolName = typeof RETIRED_WORKSPACE_AGENT_TOOL_NAMES[number]

export function isRetiredWorkspaceAgentToolName(
  toolName: unknown,
): toolName is RetiredWorkspaceAgentToolName {
  return RETIRED_WORKSPACE_AGENT_TOOL_NAMES.includes(toolName as RetiredWorkspaceAgentToolName)
}
