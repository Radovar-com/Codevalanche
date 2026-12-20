import { hasOutsideWorkspaceDeleteTarget } from "../codevalanche/workspace/workspaceCommandDenylist.ts"
import { classifyCodevalancheDesktopCommand } from "../codevalanche/workspace/workspaceCommandPolicy.ts"
import type { CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"

type WorkspaceScope = Partial<Pick<CodevalancheAgentRunState, "workspace">>

export function isCodevalancheAgentTerminalCommandAllowedBySnapshot(
  state: Pick<CodevalancheAgentRunState, "permissionMode"> & WorkspaceScope,
  input: unknown,
): boolean {
  const command = readCodevalancheAgentTerminalCommandInput(input)
  if (!command || findCodevalancheAgentTerminalDeleteRefusal(state, input)) return false
  const risk = classifyCodevalancheDesktopCommand(command).risk
  return risk === "allow" || (
    state.permissionMode === "full"
    && risk === "approval_required"
  )
}

export function findCodevalancheAgentTerminalDeleteRefusal(state: WorkspaceScope, input: unknown) {
  const command = readCodevalancheAgentTerminalCommandInput(input)
  if (!command) return null
  const workspaceRoot = extractCodevalancheAgentLocalWorkspaceRoot(state.workspace?.rootRef)
  const cwd = (input as { cwd?: unknown }).cwd
  return hasOutsideWorkspaceDeleteTarget(command, { workspaceRoot, cwd: typeof cwd === "string" ? cwd.trim() : undefined })
    ? { code: "terminal_command_blocked", message: "Delete commands must stay inside the selected workspace." }
    : null
}

export function extractCodevalancheAgentLocalWorkspaceRoot(rootRef: string | undefined): string | undefined {
  return rootRef?.startsWith("local:") ? rootRef.slice("local:".length).trim() || undefined : undefined
}

function readCodevalancheAgentTerminalCommandInput(input: unknown): string | null {
  if (!input || typeof input !== "object") return null
  const command = (input as { command?: unknown }).command
  return typeof command === "string" && command.trim() ? command : null
}
