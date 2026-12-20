export function buildCodevalancheAgentTerminalExecRiskKey(input: {
  command?: string | null
  cwd?: string | null
  shell?: string | null
  workspaceRoot?: string | null
}): string {
  const command = normalizeCodevalancheAgentTerminalRiskPart(input.command) || "empty"
  const shell = normalizeCodevalancheAgentTerminalRiskPart(input.shell) || "powershell"
  // Host execution is the only backend; the literal "local" segment keeps the
  // grant-key format stable across the removal of the retired sandbox mode.
  return `terminal:local:${shell}:${normalizeCodevalancheAgentTerminalCwdRiskPart(input.cwd, input.workspaceRoot)}:${normalizeCodevalancheAgentTerminalCommandClass(command)}:${hashCodevalancheAgentTerminalRiskText(command)}`
}

function normalizeCodevalancheAgentTerminalRiskPart(value: string | null | undefined): string {
  return (value || "").trim().toLowerCase().replace(/\\/g, "/").replace(/\s+/g, " ")
}

function normalizeCodevalancheAgentTerminalCommandClass(command: string): string {
  const token = command.trim().match(/^[^\s;&|]+/)?.[0] || "command"
  const parsed = terminalRiskBasename(token.replace(/^['"]|['"]$/g, ""))
  return parsed.replace(/\.(exe|cmd|ps1|bat)$/i, "") || "command"
}

function normalizeCodevalancheAgentTerminalCwdRiskPart(cwd: string | null | undefined, workspaceRoot: string | null | undefined): string {
  const normalizedCwd = cwd?.trim()
  const normalizedRoot = workspaceRoot?.trim()
  if (!normalizedCwd) return "workspace"
  if (!normalizedRoot) return normalizeCodevalancheAgentTerminalRiskPart(normalizedCwd) || "workspace"
  const relative = terminalRiskRelativePath(normalizedRoot, normalizedCwd)
  if (relative === null) return "outside-workspace"
  return relative ? normalizeCodevalancheAgentTerminalRiskPart(relative) : "."
}

function terminalRiskBasename(value: string): string {
  return value.replace(/\\/g, "/").split("/").filter(Boolean).at(-1)?.toLowerCase() || value.toLowerCase()
}

function terminalRiskRelativePath(root: string, cwd: string): string | null {
  const normalizedRoot = normalizeCodevalancheAgentTerminalRiskPath(root)
  const normalizedCwd = normalizeCodevalancheAgentTerminalRiskPath(cwd)
  if (!normalizedRoot || !normalizedCwd) return null
  if (normalizedCwd === normalizedRoot) return ""
  const rootPrefix = normalizedRoot.endsWith("/") ? normalizedRoot : `${normalizedRoot}/`
  return normalizedCwd.startsWith(rootPrefix) ? normalizedCwd.slice(rootPrefix.length) : null
}

function normalizeCodevalancheAgentTerminalRiskPath(value: string): string {
  const parts: string[] = []
  for (const part of value.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/g, "").toLowerCase().split("/")) {
    if (!part || part === ".") continue
    if (part === "..") parts.pop()
    else parts.push(part)
  }
  return parts.join("/")
}

function hashCodevalancheAgentTerminalRiskText(value: string): string {
  let left = 0x811c9dc5
  let right = 0x01000193
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    left = Math.imul(left ^ code, 0x01000193) >>> 0
    right = Math.imul(right ^ (code + index), 0x85ebca6b) >>> 0
  }
  return `${left.toString(16).padStart(8, "0")}${right.toString(16).padStart(8, "0")}`
}
