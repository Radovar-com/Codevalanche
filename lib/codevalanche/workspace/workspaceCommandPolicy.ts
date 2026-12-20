import { classifyWorkspaceCommandRisk } from "./workspaceCommandDenylist.ts"

export type CodevalancheDesktopCommandRisk = "allow" | "approval_required" | "blocked"

export type CodevalancheDesktopCommandPolicyDecision = {
  risk: CodevalancheDesktopCommandRisk
  reason: string
}

const BLOCKED_COMMAND_PATTERNS = [
  /\bformat\b/i,
  /\bdiskpart\b/i,
  /\bbcdedit\b/i,
  /\breg\s+delete\b/i,
  /\bshutdown\b/i,
  /\brestart-computer\b/i,
]

const APPROVAL_COMMAND_PATTERNS = [
  /\bnpm\s+(?:install|i|add)\b/i,
  /\bpnpm\s+(?:install|add)\b/i,
  /\byarn\s+(?:install|add)\b/i,
  /\bwinget\s+(?:install|upgrade|uninstall)\b/i,
  /\bchoco\s+(?:install|upgrade|uninstall)\b/i,
  /\bscoop\s+(?:install|update|uninstall)\b/i,
  /\bgit\s+push\b/i,
  /\bgit\s+clean\b/i,
  /\bgit\s+reset\b[\s\S]*\b--hard\b/i,
  /\bcurl\b/i,
  /\biwr\b/i,
  /\birm\b/i,
  /\bwget\b/i,
  /\bcertutil\b/i,
  /\bbitsadmin\b/i,
  /\binvoke-webrequest\b/i,
  /\binvoke-restmethod\b/i,
  /\bpowershell\b[\s\S]*\b-encodedcommand\b/i,
  /\b(?:powershell|pwsh)(?:\.exe)?\b[\s\S]*(?:^|\s)-(?:encodedcommand|enc|e)\b/i,
  /\b(?:powershell|pwsh)(?:\.exe)?\b[\s\S]*(?:^|\s)-(?:c|command)\b[\s\S]*(?:\b(?:curl|iwr|irm|wget|certutil|bitsadmin|invoke-webrequest|invoke-restmethod)\b|\biex\b|\binvoke-expression\b)/i,
  /\bstart-process\b/i,
]

const INLINE_EVAL_COMMANDS = new Set([
  "node",
  "deno",
  "bun",
  "python",
  "python3",
  "ruby",
  "perl",
  "php",
])

const SHELL_LAUNCHER_COMMANDS = new Set([
  "powershell",
  "pwsh",
  "cmd",
  "bash",
  "sh",
  "zsh",
])

const PIPE_APPROVAL_SINKS = new Set([
  ...INLINE_EVAL_COMMANDS,
  ...SHELL_LAUNCHER_COMMANDS,
  "iex",
  "invoke-expression",
  "remove-item",
  "ri",
  "rm",
  "rmdir",
  "rd",
  "del",
  "erase",
])

const FILESYSTEM_MUTATION_COMMANDS = new Set([
  "remove-item",
  "ri",
  "rm",
  "rmdir",
  "rd",
  "del",
  "erase",
  "move-item",
  "mv",
  "move",
  "ren",
  "rename",
  "rename-item",
])

export function classifyCodevalancheDesktopCommand(command: string): CodevalancheDesktopCommandPolicyDecision {
  const normalized = command.trim()
  if (!normalized) {
    return {
      risk: "blocked",
      reason: "Empty commands are not valid runtime actions.",
    }
  }

  const workspaceDecision = classifyWorkspaceCommandRisk(normalized)
  if (workspaceDecision.risk !== "allow") {
    return {
      risk: workspaceDecision.risk,
      reason: workspaceDecision.reason,
    }
  }

  if (BLOCKED_COMMAND_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return {
      risk: "blocked",
      reason: "Command matches a destructive system-level pattern.",
    }
  }

  const unvettedReason = findUnvettedCommandApprovalReason(normalized)
  if (unvettedReason) {
    return {
      risk: "approval_required",
      reason: unvettedReason,
    }
  }

  if (APPROVAL_COMMAND_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return {
      risk: "approval_required",
      reason: "Command can change external state, install software, or use the network.",
    }
  }

  return {
    risk: "allow",
    reason: "Command is allowed inside the selected workspace.",
  }
}

function findUnvettedCommandApprovalReason(command: string): string | null {
  if (hasShellCommandSubstitution(command)) {
    return "Shell command substitution cannot be safely auto-approved and requires explicit approval."
  }
  if (hasDirectExpressionEvaluation(command)) {
    return "Shell expression evaluation is arbitrary code execution and requires explicit approval."
  }
  const tokens = tokenizeCodevalancheDesktopCommand(command)
  const normalizedTokens = tokens.map(normalizePolicyToken).filter(Boolean)
  if (hasInlineInterpreterEval(normalizedTokens)) {
    return "Inline interpreter evaluation is arbitrary code execution and requires explicit approval."
  }
  if (hasInlineShellCommand(normalizedTokens)) {
    return "Inline shell command launchers cannot be safely vetted statically and require explicit approval."
  }
  if (hasPipeIntoUnvettedRuntime(normalizedTokens)) {
    return "Piping into a shell, interpreter, expression evaluator, or mutating command requires explicit approval."
  }
  if (hasUnsafeFilesystemMutation(normalizedTokens)) {
    return "Filesystem mutation targets a sensitive or outside-workspace path and requires explicit approval."
  }
  return null
}

function hasShellCommandSubstitution(command: string): boolean {
  return command.includes("$(") || command.includes("`")
}

function hasDirectExpressionEvaluation(command: string): boolean {
  return /(?:^|[;&|]\s*)(?:eval|iex|invoke-expression)\b/i.test(command)
}

function hasInlineInterpreterEval(tokens: string[]): boolean {
  for (let index = 0; index < tokens.length; index += 1) {
    const commandName = normalizePolicyCommandName(tokens[index])
    if (!INLINE_EVAL_COMMANDS.has(commandName)) continue
    const fused = parseFusedPolicyCommandFlag(tokens[index])
    if (fused && isInlineEvalFlag(commandName, fused.flag)) return true
    if (commandName === "deno" && fused?.flag === "eval") return true
    const segment = collectPolicyCommandSegment(tokens, index)
    for (let segmentIndex = 1; segmentIndex < segment.length; segmentIndex += 1) {
      const token = segment[segmentIndex]
      if (commandName === "deno" && token === "eval") return true
      if (isInlineEvalFlag(commandName, token)) return true
      if (token === "--") break
      if (!token.startsWith("-")) break
    }
  }
  return false
}

function hasInlineShellCommand(tokens: string[]): boolean {
  for (let index = 0; index < tokens.length; index += 1) {
    const commandName = normalizePolicyCommandName(tokens[index])
    if (!SHELL_LAUNCHER_COMMANDS.has(commandName)) continue
    const segment = collectPolicyCommandSegment(tokens, index)
    const fused = parseFusedPolicyCommandFlag(tokens[index])
    if (fused && isInlineShellCommandFlag(commandName, fused.flag, segment[1])) return true
    for (let segmentIndex = 1; segmentIndex < segment.length; segmentIndex += 1) {
      const token = segment[segmentIndex]
      if (isInlineShellCommandFlag(commandName, token, segment[segmentIndex + 1])) return true
      if (token === "--") break
      if (!token.startsWith("-") && !token.startsWith("/")) break
    }
  }
  return false
}

function hasPipeIntoUnvettedRuntime(tokens: string[]): boolean {
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index] !== "|") continue
    const next = tokens[index + 1]
    if (!next) continue
    if (PIPE_APPROVAL_SINKS.has(normalizePolicyCommandName(next))) return true
  }
  return false
}

function hasUnsafeFilesystemMutation(tokens: string[]): boolean {
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index] === ">" || tokens[index] === ">>") {
      const target = tokens[index + 1]
      if (target && isSensitivePolicyPathTarget(target)) return true
      continue
    }

    const commandName = normalizePolicyCommandName(tokens[index])
    if (!FILESYSTEM_MUTATION_COMMANDS.has(commandName)) continue
    const segment = collectPolicyCommandSegment(tokens, index)
    const targets = extractFilesystemMutationTargets(segment)
    if (targets.some(isSensitivePolicyPathTarget)) return true
  }
  return false
}

function isInlineEvalFlag(commandName: string, token: string): boolean {
  if (token === "--eval" || token.startsWith("--eval=")) return true
  if (token === "--print" || token.startsWith("--print=")) return true
  if (token === "-e" || token === "-p" || token === "-c") return true
  if ((commandName === "node" || commandName === "bun") && /^-[a-z]*[ep][a-z]*$/i.test(token)) return true
  if (commandName === "php" && token === "-r") return true
  return false
}

function isInlineShellCommandFlag(commandName: string, token: string, nextToken: string | undefined): boolean {
  const hasArgument = Boolean(nextToken) || /^-(?:c|command|encodedcommand|enc|e)(?:[:=].+)$/i.test(token)
  if (!hasArgument) return false
  if (commandName === "cmd") return token === "/c" || token === "/k"
  if (commandName === "powershell" || commandName === "pwsh") {
    return token === "-c" ||
      token === "-command" ||
      token.startsWith("-command:") ||
      token.startsWith("-command=") ||
      token === "-encodedcommand" ||
      token === "-enc" ||
      token === "-e"
  }
  return token === "-c" || /^-[a-z]*c[a-z]*$/i.test(token)
}

function extractFilesystemMutationTargets(segment: string[]): string[] {
  const targets: string[] = []
  const namedPathParameters = new Set([
    "-path",
    "-literalpath",
    "-literal-path",
    "-destination",
    "-target",
  ])
  for (let index = 1; index < segment.length; index += 1) {
    const token = segment[index]
    if (!token || token === "--") continue
    const inlinePath = parseInlinePolicyPathParameter(token)
    if (inlinePath !== null) {
      if (inlinePath) targets.push(inlinePath)
      continue
    }
    if (namedPathParameters.has(token)) {
      const next = segment[index + 1]
      if (next && !isPolicyCommandSeparator(next)) {
        targets.push(next)
        index += 1
      }
      continue
    }
    if (isPolicyMutationFlag(token)) continue
    if (token.startsWith("-") || token.startsWith("/")) continue
    targets.push(token)
  }
  return targets
}

function parseInlinePolicyPathParameter(token: string): string | null {
  const match = /^-(?:literal-?path|path|destination|target)(?::|=)(.*)$/i.exec(token)
  return match ? match[1] || "" : null
}

function isPolicyMutationFlag(token: string): boolean {
  return token === "-recurse" ||
    token === "--recursive" ||
    token === "-force" ||
    token === "--force" ||
    token === "/s" ||
    token === "/q" ||
    token === "/f" ||
    /^-[a-z]+$/i.test(token)
}

function isSensitivePolicyPathTarget(target: string): boolean {
  const normalizedTarget = target.trim().replace(/^["']|["']$/g, "")
  const lowerTarget = normalizedTarget.toLowerCase()
  if (!normalizedTarget) return true
  if (lowerTarget === "~" ||
    lowerTarget.startsWith("~/") ||
    lowerTarget.startsWith("~\\") ||
    lowerTarget.startsWith("%userprofile%") ||
    lowerTarget.startsWith("%home%") ||
    lowerTarget.startsWith("$home") ||
    lowerTarget.startsWith("${home}") ||
    lowerTarget.startsWith("$env:userprofile") ||
    lowerTarget.startsWith("$env:home")) {
    return true
  }
  if (/^[a-z]:[\\/]/i.test(normalizedTarget) || /^\\/.test(normalizedTarget) || normalizedTarget.startsWith("/")) {
    return true
  }
  if (/[${}%]/.test(normalizedTarget)) return true
  return normalizedTarget.split(/[\\/]+/).some((segment) => segment === "..")
}

function tokenizeCodevalancheDesktopCommand(command: string): string[] {
  const tokens: string[] = []
  let current = ""
  let quote: "'" | "\"" | null = null
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (quote) {
      if (char === quote) {
        quote = null
      } else {
        current += char
      }
      continue
    }
    if (char === "'" || char === "\"") {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current)
        current = ""
      }
      continue
    }
    if (char === ";" || char === "|") {
      if (current) {
        tokens.push(current)
        current = ""
      }
      tokens.push(char)
      continue
    }
    if (char === "&") {
      if (current) {
        tokens.push(current)
        current = ""
      }
      if (command[index + 1] === "&") {
        tokens.push("&&")
        index += 1
      } else {
        tokens.push("&")
      }
      continue
    }
    if (char === ">") {
      if (current) {
        tokens.push(current)
        current = ""
      }
      if (command[index + 1] === ">") {
        tokens.push(">>")
        index += 1
      } else {
        tokens.push(">")
      }
      continue
    }
    current += char
  }
  if (current) tokens.push(current)
  return tokens
}

function collectPolicyCommandSegment(tokens: string[], commandIndex: number): string[] {
  const segment: string[] = []
  for (let index = commandIndex; index < tokens.length; index += 1) {
    if (isPolicyCommandSeparator(tokens[index])) break
    segment.push(tokens[index])
  }
  return segment
}

function isPolicyCommandSeparator(token: string): boolean {
  return token === ";" || token === "|" || token === "&&" || token === "||"
}

function normalizePolicyToken(token: string): string {
  return token
    .trim()
    .replace(/^&+/, "")
    .replace(/^["']|["']$/g, "")
    .toLowerCase()
}

function normalizePolicyCommandName(token: string): string {
  const normalized = normalizePolicyToken(token)
  const leaf = normalized.split(/[\\/]/).pop() || normalized
  const commandName = leaf.replace(/\.(?:exe|cmd|bat|ps1)$/, "")
  return parseFusedPolicyCommandFlag(commandName)?.commandName || commandName
}

function parseFusedPolicyCommandFlag(token: string): { commandName: string; flag: string } | null {
  const normalized = normalizePolicyToken(token).replace(/\.(?:exe|cmd|bat|ps1)$/, "")
  const match = /^(node|deno|bun|python|python3|ruby|perl|php|powershell|pwsh|cmd|bash|sh|zsh)-(eval|print|encodedcommand|command|enc|e|p|c|k|r)$/i.exec(normalized)
  if (!match) return null
  const commandName = match[1]
  const rawFlag = match[2]
  if (commandName === "cmd") return { commandName, flag: `/${rawFlag}` }
  if (rawFlag === "eval") return { commandName, flag: commandName === "deno" ? "eval" : "--eval" }
  if (rawFlag === "print") return { commandName, flag: "--print" }
  return { commandName, flag: `-${rawFlag}` }
}
