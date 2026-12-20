import type {
  CodevalancheAgentRunStepKind,
  CodevalancheAgentRunStepFileAction,
} from "./codevalancheAgentRunStepModel.ts"
import type { CodevalancheCodexSubagent } from "./codevalancheAgentCodexSubagents.ts"
import { describeCodevalancheShellCommand } from "./codevalancheAgentShellCommandDisplay.ts"
import { uniqueStrings, normalizeKey, readString, isRecord } from "./codevalancheAgentRunStepText.ts"
import { isEnvironmentValueCommand, isEnvironmentFilePath } from "./codevalancheAgentRunStepOutput.ts"

/** Claude Code tools that are shown elsewhere (the plan, the question row) or are not work. */
const CLAUDE_TOOLS_SHOWN_ELSEWHERE: ReadonlySet<string> = new Set([
  "todowrite",
  "askuserquestion",
  "exitplanmode",
  // Plan in chat 1.2: Claude Code's incremental task list tools feed the plan.
  "taskcreate",
  "taskupdate",
  "tasklist",
  "taskget",
])

// ── what each harness item is ────────────────────────────────────────────

type StepSeed = {
  kind: CodevalancheAgentRunStepKind
  label: string
  fileAction?: CodevalancheAgentRunStepFileAction | null
  toolName?: string | null
  outputHidden?: boolean
  description?: string
  background?: boolean
}

function describeCommand(command: unknown, actions?: unknown): StepSeed {
  const shown = describeCodevalancheShellCommand(command, { actions })
  return { kind: "command", label: shown, outputHidden: isEnvironmentValueCommand(shown) }
}

export function describeCodexItem(item: Record<string, unknown>, relativePath: (value: string) => string): StepSeed | null {
  const type = normalizeKey(readString(item.type))
  if (type === "commandexecution") {
    const actions = Array.isArray(item.commandActions) ? item.commandActions.filter(isRecord) : []
    const seed = describeCommand(item.command, item.commandActions)
    if (actions.length > 0 && actions.every((action) => action.type === "read")) {
      const paths = uniqueStrings(actions.map((action) => readString(action.path) || readString(action.name)))
      if (paths.length > 0) {
        return {
          kind: "file_read",
          label: paths.map(relativePath).join(", "),
          outputHidden: seed.outputHidden || paths.some(isEnvironmentFilePath),
        }
      }
    }
    if (actions.length > 0 && actions.every((action) => action.type === "search" || normalizeKey(readString(action.type)) === "listfiles")) {
      return { ...seed, kind: "search" }
    }
    return seed
  }
  if (type === "filechange") {
    const changes = Array.isArray(item.changes) ? item.changes.filter(isRecord) : []
    const paths = uniqueStrings(changes.map((change) => readString(change.path)))
    const kinds = changes.map((change) => normalizeKey(isRecord(change.kind) ? readString(change.kind.type) : readString(change.kind)))
    const fileAction: CodevalancheAgentRunStepFileAction = kinds.length > 0 && kinds.every((kind) => kind === "add")
      ? "create"
      : kinds.length > 0 && kinds.every((kind) => kind === "delete")
        ? "delete"
        : "edit"
    return {
      kind: "file_edit",
      label: paths.map(relativePath).join(", "),
      fileAction,
      outputHidden: paths.some(isEnvironmentFilePath),
    }
  }
  if (type === "mcptoolcall") {
    const tool = readString(item.tool)
    const server = readString(item.server)
    return describeNamedTool(tool, item.arguments, server)
  }
  if (type === "dynamictoolcall") {
    return describeNamedTool(readString(item.tool), item.arguments, "")
  }
  if (type === "websearch") {
    const action = isRecord(item.action) ? item.action : null
    const queries = Array.isArray(action?.queries) ? action.queries : []
    const label = readString(item.query) || readString(action?.query) || readString(action?.url) || readString(queries[0])
    return { kind: "web", label }
  }
  if (type === "imageview") {
    const path = readString(item.path)
    return { kind: "file_read", label: path ? relativePath(path) : "" }
  }
  // #200: a picture the model generated is a step of the turn (running, done or failed); the picture is drawn above the answer.
  if (type === "imagegeneration") return { kind: "tool", toolName: "image_generation", label: readString(item.revisedPrompt).slice(0, 160) }
  // RETIRED HERE (lane D3, Q76): `collabAgentToolCall` as a row of its own. The
  // owner's run showed three bare "wait" rows for its subagents; subagent items
  // are now read by `acceptCodexSubagentItem`, one row per subagent.
  return null
}

/**
 * The action a Codex review names (`action: { type: "command", command, cwd }`),
 * for a step the review opens before its own item arrived.
 */
export function describeCodexReviewAction(action: unknown): StepSeed {
  const record = isRecord(action) ? action : {}
  const type = readString(record.type)
  if (normalizeKey(type) === "command") return describeCommand(record.command)
  return { kind: "tool", toolName: type || null, label: "" }
}

/** Lane D3: a subagent row's label: its name, else the first line of its task. */
export function describeSubagentLabel(subagent: CodevalancheCodexSubagent): string {
  return subagent.name || (subagent.task ?? "").split(/\r?\n/u)[0]?.trim() || ""
}

export function readCodexItemOutput(item: Record<string, unknown>): string | null {
  const type = normalizeKey(readString(item.type))
  if (type === "commandexecution") {
    const aggregated = typeof item.aggregatedOutput === "string"
      ? item.aggregatedOutput
      : typeof item.aggregated_output === "string" ? item.aggregated_output : null
    return aggregated
  }
  if (type === "filechange") {
    const changes = Array.isArray(item.changes) ? item.changes.filter(isRecord) : []
    const diffs = changes.map((change) => typeof change.diff === "string" ? change.diff : "").filter(Boolean)
    return diffs.length > 0 ? diffs.join("\n") : null
  }
  if (type === "mcptoolcall") {
    const error = isRecord(item.error) ? readString(item.error.message) : ""
    if (error) return error
    const result = isRecord(item.result) ? item.result : null
    return readContentBlocksText(result?.content)
  }
  if (type === "dynamictoolcall") {
    const items = Array.isArray(item.contentItems) ? item.contentItems : []
    const text = items
      .map((entry) => isRecord(entry) && typeof entry.text === "string" ? entry.text : "")
      .filter(Boolean)
      .join("\n")
    return text || null
  }
  return null
}

export function describeClaudeTool(name: string, input: unknown, relativePath: (value: string) => string): StepSeed | null {
  const key = name.trim().toLowerCase()
  if (CLAUDE_TOOLS_SHOWN_ELSEWHERE.has(key)) return null
  const args = isRecord(input) ? input : {}
  const path = readString(args.file_path) || readString(args.notebook_path) || readString(args.path)
  switch (key) {
    case "bash":
    case "powershell":
      // 11 Oct 2026: the model's own one-line description is what the row says.
      return { ...describeCommand(args.command), description: readString(args.description), background: args.run_in_background === true }
    case "read":
    case "notebookread":
      return { kind: "file_read", label: path ? relativePath(path) : "", outputHidden: isEnvironmentFilePath(path) }
    case "edit":
    case "multiedit":
    case "notebookedit":
      return { kind: "file_edit", fileAction: "edit", label: path ? relativePath(path) : "", outputHidden: isEnvironmentFilePath(path) }
    case "write":
      return { kind: "file_edit", fileAction: "write", label: path ? relativePath(path) : "", outputHidden: isEnvironmentFilePath(path) }
    case "grep":
    case "glob": {
      const pattern = readString(args.pattern)
      return { kind: "search", label: [pattern, path ? relativePath(path) : ""].filter(Boolean).join(" · ") }
    }
    case "ls":
      return { kind: "search", label: path ? relativePath(path) : "" }
    case "webfetch":
      return { kind: "web", label: readString(args.url) }
    case "websearch":
      return { kind: "web", label: readString(args.query) }
    case "task":
    case "agent":
      // 9 Oct 2026: a Claude Code subagent is a subagent row (as a Codex one
      // is), not a generic tool. Its own tools stay out of the parent's list.
      return { kind: "subagent", toolName: name, label: readString(args.description) || readString(args.subagent_type) }
    default:
      break
  }
  const mcp = /^mcp__(.+?)__(.+)$/u.exec(name.trim())
  if (mcp) {
    if (mcp[2] === "approval_prompt") return null
    return describeNamedTool(mcp[2]!, input, mcp[1]!)
  }
  const target = readString(args.command) || path || readString(args.pattern) || readString(args.url) || readString(args.query)
  return { kind: "tool", toolName: name, label: target && target === readString(args.command) ? describeCodevalancheShellCommand(target) : target }
}

function describeNamedTool(tool: string, args: unknown, server: string): StepSeed {
  const kind: CodevalancheAgentRunStepKind = /^browser_|^preview_/u.test(tool)
    ? "browser"
    : /^computer_/u.test(tool)
      ? "computer_use"
      : "tool"
  if (kind === "tool") {
    return { kind, toolName: tool || null, label: [server, tool].filter(Boolean).join(" · ") }
  }
  const summary = summarizeToolArguments(args)
  return { kind, toolName: tool || null, label: [tool, summary].filter(Boolean).join(" ") }
}

/**
 * One argument that says what the action was about. Never `text`: what an agent
 * types into a page or an app can be a password.
 */
function summarizeToolArguments(args: unknown): string {
  if (!isRecord(args)) return ""
  for (const key of ["url", "name", "appId", "application", "title", "query", "path", "key", "tabId", "ref"]) {
    const value = args[key]
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 160)
  }
  return ""
}

export function describeNativeTool(
  capabilityId: string,
  toolInput: unknown,
  relativePath: (value: string) => string,
): StepSeed {
  const input = isRecord(toolInput) ? toolInput : {}
  const path = readString(input.path)
  switch (capabilityId) {
    case "terminal.exec":
      return describeCommand(input.command)
    case "fs.read_file":
      return { kind: "file_read", label: path ? relativePath(path) : "", outputHidden: isEnvironmentFilePath(path) }
    case "fs.write_file":
      return { kind: "file_edit", fileAction: "write", label: path ? relativePath(path) : "", outputHidden: isEnvironmentFilePath(path) }
    case "fs.edit_file":
      return { kind: "file_edit", fileAction: "edit", label: path ? relativePath(path) : "", outputHidden: isEnvironmentFilePath(path) }
    case "fs.list_dir":
    case "fs.search":
      return { kind: "search", label: readString(input.query) || readString(input.pattern) || (path ? relativePath(path) : "") }
    case "web.fetch":
      return { kind: "web", label: readString(input.url) }
    case "web.search":
      return { kind: "web", label: readString(input.query) }
    case "browser":
    case "preview":
      return { kind: "browser", toolName: capabilityId, label: readString(input.url) || readString(input.action) }
    case "mcp.call":
      return describeNamedTool(readString(input.toolName), input.arguments, readString(input.serverId))
    default:
      if (capabilityId.startsWith("git.")) return { kind: "command", label: capabilityId.replace(".", " ") }
      return { kind: "tool", toolName: capabilityId || null, label: "" }
  }
}

export function readClaudeToolResultText(content: unknown): string | null {
  if (typeof content === "string") return content
  return readContentBlocksText(content)
}

function readContentBlocksText(content: unknown): string | null {
  if (!Array.isArray(content)) return null
  const text = content
    .map((block) => isRecord(block) && typeof block.text === "string" ? block.text : "")
    .filter(Boolean)
    .join("\n")
  return text || null
}
