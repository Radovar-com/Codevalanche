import type { CodevalancheAgentCapability } from "./codevalancheAgentPlatformKernel.ts"

export const CODEVALANCHE_AGENT_FS_READ_FILE_CAPABILITY: CodevalancheAgentCapability = {
  id: "fs.read_file",
  v: 1,
  inputSchema: { type: "object", required: ["relativePath"] },
  outputSchema: { type: "object", required: ["relativePath", "content", "encoding"] },
  risk: "low",
  requires: ["fs.read"],
  cancelPolicy: "boundary_only",
}

export const CODEVALANCHE_AGENT_ARTIFACT_READ_PAGE_CAPABILITY: CodevalancheAgentCapability = {
  id: "artifact.read_page",
  v: 1,
  inputSchema: { type: "object", required: ["sha256", "cursor"] },
  outputSchema: { type: "object", required: ["format", "sha256", "charCount", "page", "nextCursor"] },
  risk: "low",
  requires: ["fs.read"],
  cancelPolicy: "boundary_only",
}

export const CODEVALANCHE_AGENT_FS_LIST_DIR_CAPABILITY: CodevalancheAgentCapability = {
  id: "fs.list_dir",
  v: 1,
  inputSchema: { type: "object" },
  outputSchema: { type: "object", required: ["relativePath", "entries", "truncated"] },
  risk: "low",
  requires: ["fs.read"],
  cancelPolicy: "boundary_only",
}

export const CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY: CodevalancheAgentCapability = {
  id: "fs.write_file",
  v: 1,
  inputSchema: { type: "object", required: ["relativePath", "content"] },
  outputSchema: { type: "object", required: ["relativePath", "bytesWritten", "encoding", "snapshot"] },
  risk: "high",
  requires: ["fs.write"],
  cancelPolicy: "reversible",
}

export const CODEVALANCHE_AGENT_FS_SEARCH_CAPABILITY: CodevalancheAgentCapability = {
  id: "fs.search",
  v: 1,
  inputSchema: { type: "object", required: ["query"] },
  outputSchema: { type: "object", required: ["query", "matches", "filesScanned", "truncated"] },
  risk: "low",
  requires: ["fs.read"],
  cancelPolicy: "boundary_only",
}

export const CODEVALANCHE_AGENT_FS_EDIT_FILE_CAPABILITY: CodevalancheAgentCapability = {
  id: "fs.edit_file",
  v: 1,
  inputSchema: { type: "object", required: ["relativePath", "oldText", "newText"] },
  outputSchema: { type: "object", required: ["relativePath", "replacements", "bytesWritten", "encoding", "snapshot"] },
  risk: "high",
  requires: ["fs.write"],
  cancelPolicy: "reversible",
}

export const CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY: CodevalancheAgentCapability = {
  id: "terminal.exec",
  v: 1,
  inputSchema: { type: "object", required: ["command"] },
  outputSchema: { type: "object", required: ["command", "exitCode", "stdout", "stderr"] },
  risk: "critical",
  requires: ["terminal.exec"],
  cancelPolicy: "non_cancelable_after_start",
}

export const CODEVALANCHE_AGENT_GIT_STATUS_CAPABILITY: CodevalancheAgentCapability = {
  id: "git.status",
  v: 1,
  inputSchema: { type: "object" },
  outputSchema: { type: "object", required: ["clean", "porcelain"] },
  risk: "low",
  requires: ["git.read"],
  cancelPolicy: "boundary_only",
}

export const CODEVALANCHE_AGENT_GIT_DIFF_CAPABILITY: CodevalancheAgentCapability = {
  id: "git.diff",
  v: 1,
  inputSchema: { type: "object" },
  outputSchema: { type: "object", required: ["staged", "diff", "truncated"] },
  risk: "low",
  requires: ["git.read"],
  cancelPolicy: "boundary_only",
}

export const CODEVALANCHE_AGENT_GIT_LOG_CAPABILITY: CodevalancheAgentCapability = {
  id: "git.log",
  v: 1,
  inputSchema: { type: "object" },
  outputSchema: { type: "object", required: ["entries", "truncated"] },
  risk: "low",
  requires: ["git.read"],
  cancelPolicy: "boundary_only",
}

export const CODEVALANCHE_AGENT_MODEL_INVOKE_CAPABILITY: CodevalancheAgentCapability = {
  id: "model.invoke",
  v: 1,
  inputSchema: { type: "object", required: ["providerId", "modelId", "messages"] },
  outputSchema: { type: "object", required: ["providerId", "modelId", "text"] },
  risk: "medium",
  requires: ["model.invoke"],
  cancelPolicy: "boundary_only",
}

export const CODEVALANCHE_AGENT_PLANNER_PROPOSE_CAPABILITY: CodevalancheAgentCapability = {
  id: "planner.propose",
  v: 1,
  inputSchema: { type: "object", required: ["goal"] },
  outputSchema: { type: "object", required: ["planId", "providerId", "goal", "summary", "steps"] },
  risk: "medium",
  requires: ["model.invoke"],
  cancelPolicy: "boundary_only",
}

export const CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY: CodevalancheAgentCapability = {
  id: "external_agent.run",
  v: 1,
  inputSchema: { type: "object", required: ["workspaceRoot", "prompt", "selectedModelId"] },
  outputSchema: { type: "object", required: ["worktreePath", "exitCode", "diffArtifact", "evidenceCount"] },
  risk: "medium",
  requires: [],
  cancelPolicy: "boundary_only",
}

export const CODEVALANCHE_AGENT_WEB_FETCH_CAPABILITY: CodevalancheAgentCapability = {
  id: "web.fetch",
  v: 1,
  inputSchema: { type: "object", required: ["url"] },
  outputSchema: { type: "object", required: ["url", "status", "contentType", "text", "truncated"] },
  risk: "medium",
  requires: ["network"],
  cancelPolicy: "boundary_only",
}

export const CODEVALANCHE_AGENT_WEB_SEARCH_CAPABILITY: CodevalancheAgentCapability = {
  id: "web.search",
  v: 1,
  inputSchema: { type: "object", required: ["query"] },
  outputSchema: { type: "object", required: ["query", "results", "truncated"] },
  risk: "medium",
  requires: ["network"],
  cancelPolicy: "boundary_only",
}

export const CODEVALANCHE_AGENT_MCP_SEARCH_CAPABILITY: CodevalancheAgentCapability = {
  id: "mcp.search",
  v: 1,
  inputSchema: { type: "object", required: ["query"] },
  outputSchema: { type: "object", required: ["query", "results"] },
  risk: "medium",
  requires: ["plugin.execute"],
  cancelPolicy: "boundary_only",
}

export const CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY: CodevalancheAgentCapability = {
  id: "mcp.call",
  v: 1,
  inputSchema: {
    type: "object",
    required: ["serverId", "toolName", "schemaRevision", "discoveryLeaseId", "arguments"],
  },
  outputSchema: { type: "object", required: ["content"] },
  risk: "critical",
  requires: ["plugin.execute"],
  cancelPolicy: "non_cancelable_after_start",
}
