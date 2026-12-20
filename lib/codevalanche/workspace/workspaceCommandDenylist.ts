export type WorkspaceCommandRisk = "allow" | "approval_required" | "blocked"

export type WorkspaceCommandPolicyDecision = {
  reason: string
  risk: WorkspaceCommandRisk
}

/**
 * Path containment is a server concern. Browser consumers use the conservative
 * lexical fallback; Node callers inject the real filesystem-aware resolver.
 */
export type WorkspaceCommandRiskOptions = {
  cwd?: string | null
  workspaceRoot?: string | null
  isTargetOutsideWorkspace?: (target: string, context: Pick<WorkspaceCommandRiskOptions, "cwd" | "workspaceRoot">) => boolean
}

export function findBlockedWorkspaceCommandReason(
  command: string,
  options: WorkspaceCommandRiskOptions = {},
): string | null {
  const decision = classifyWorkspaceCommandRisk(command, options)
  return decision.risk === "blocked" ? decision.reason : null
}

export function classifyWorkspaceCommandRisk(
  command: string,
  options: WorkspaceCommandRiskOptions = {},
): WorkspaceCommandPolicyDecision {
  const normalized = command.replace(/\s+/g, " ").trim().toLowerCase()
  if (!normalized) {
    return { risk: "blocked", reason: "Command is empty." }
  }
  if (/\b(shutdown|restart-computer|stop-computer|reboot|format|reg(?:edit)?|bcdedit|diskpart)\b/i.test(command)) {
    return { risk: "blocked", reason: "Command is blocked by the destructive system command denylist." }
  }
  const destructiveDeleteDecision = classifyDestructiveDeleteCommand(command, options)
  if (destructiveDeleteDecision) {
    return destructiveDeleteDecision
  }
  const destructiveSystemDecision = classifyDestructiveSystemCommand(command)
  if (destructiveSystemDecision) {
    return destructiveSystemDecision
  }
  const destructiveEvalDecision = classifyDestructiveEvalCommand(command, options)
  if (destructiveEvalDecision) {
    return destructiveEvalDecision
  }
  if (/\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b/i.test(command) && /(?:\|\s*(?:sh|bash|pwsh|powershell)|iex|invoke-expression)/i.test(command)) {
    return { risk: "blocked", reason: "Piping downloaded network content into a shell is blocked." }
  }
  if (/(?:^|[;&|]\s*)[&.]\s*(?:\$|\()|`|\$\(|(?:^|\s)-(?:encodedcommand|enc)\b/i.test(command)) {
    return {
      risk: "approval_required",
      reason: "Dynamic shell evaluation cannot be proven safe; explicit approval is required.",
    }
  }
  return { risk: "allow", reason: "Command is allowed inside the selected workspace." }
}

/**
 * THE TARGETS AN ALLOWED RECURSIVE DELETE WOULD ACTUALLY HAND TO A SHELL.
 *
 * `classifyWorkspaceCommandRisk` answers a question about the command TEXT:
 * "does this target stay inside the workspace". That question has an answer
 * without touching a disk, and the answer for `rm -rf ./node_modules` is yes.
 * The second question — "what is INSIDE that target" — has no answer here, only
 * at the launch site, so this exports the parse and nothing more: the same
 * tokenizer, the same delete-command set, the same recursive-flag test the risk
 * classifier already uses, with the targets returned WITH THEIR CASE INTACT so a
 * caller can resolve them against a real filesystem.
 *
 * Recursive is the whole condition. A non-recursive delete cannot walk anywhere,
 * so nothing here widens what the policy allows or denies; it only tells a
 * caller which paths a recursive delete is about to descend into.
 */
export function extractWorkspaceRecursiveDeleteTargets(command: string): readonly string[] {
  const rawTokens = tokenizeShellCommand(command)
  const targets: string[] = []
  for (let index = 0; index < rawTokens.length; index += 1) {
    if (!isDeleteCommandToken(normalizeShellToken(rawTokens[index]))) continue
    const rawSegment = collectCommandSegment(rawTokens, index)
    const normalizedSegment = rawSegment.map(normalizeShellToken)
    if (!normalizedSegment.some(isExplicitRecursiveDeleteFlag)) continue
    for (const target of extractDeleteTargets(normalizedSegment, rawSegment.map(stripShellToken))) {
      if (target) targets.push(target)
    }
  }
  return targets
}

export function hasOutsideWorkspaceDeleteTarget(
  command: string,
  { cwd, workspaceRoot }: Pick<WorkspaceCommandRiskOptions, "cwd" | "workspaceRoot">,
): boolean {
  const tokens = tokenizeShellCommand(command)
  const standalone = tokens[0] === "&" ? tokens.slice(1) : tokens
  if (hasOutsideRobocopyMirrorDestination(standalone, cwd, workspaceRoot)) return true
  for (let index = 0; index < tokens.length; index += 1) {
    const preceding = tokens[index - 1]
    if (index > 0 && preceding !== "&" && !isShellCommandSeparator(preceding)) continue
    if (!isDeleteCommandToken(normalizeSystemCommandName(tokens[index]))) continue
    const segment = collectCommandSegment(tokens, index)
    const targets = extractDeleteTargets(segment.map(normalizeShellToken), segment.map(stripShellToken))
    if (targets.some((target) => isWorkspaceDeleteTargetOutside(target, cwd, workspaceRoot))) return true
  }
  return false
}

function hasOutsideRobocopyMirrorDestination(
  tokens: string[],
  cwd: string | undefined | null,
  workspaceRoot: string | undefined | null,
): boolean {
  const [executable, , destination] = tokens
  const name = executable && normalizeShellToken(executable).split(/[\\/]/).at(-1)
  if (name !== "robocopy" && name !== "robocopy.exe") return false
  // Only a standalone invocation gives both guards the same directory context.
  if (tokens.some((token) => isShellCommandSeparator(token) || ["&", ">", ">>"].includes(token))) return false
  const switches = tokens.slice(1).map(normalizeShellToken)
  if (switches.includes("/l") || !switches.some((option) => option === "/mir" || option === "/purge")) return false
  return !destination || /^(?:~|[\\/](?![\\/]))|[\0$%*?{}]/.test(destination)
    || isWorkspaceDeleteTargetOutside(destination, cwd, workspaceRoot)
}

function isWorkspaceDeleteTargetOutside(
  target: string,
  cwd: string | undefined | null,
  workspaceRoot: string | undefined | null,
): boolean {
  if (isHomeReferenceTarget(target.toLowerCase())) return true
  const root = resolveShellPath(workspaceRoot ?? "")
  if (!root) return true
  const workingPath = cwd ? resolveShellPath(cwd, root) : root
  if (!workingPath) return true
  const destination = resolveShellPath(target, workingPath)
  return !destination || (destination !== root && !destination.startsWith(root.endsWith("/") ? root : root + "/"))
}

function resolveShellPath(value: string, base = ""): string | null {
  const normalized = value.replace(/\\/g, "/")
  if (/^[a-z]:(?!\/)/i.test(normalized)) return null
  const drive = /^[a-z]:/i.exec(base)?.[0] ?? ""
  const absolute = normalized.startsWith("/") && !normalized.startsWith("//")
    ? drive + normalized
    : isAbsoluteTarget(normalized) ? normalized : base ? base + "/" + normalized : normalized
  const prefix = /^(?:[a-z]:\/|\/\/[^/]+\/[^/]+(?:\/|$)|\/)/i.exec(absolute)?.[0]
  if (!prefix) return null
  const parts: string[] = []
  for (const part of absolute.slice(prefix.length).split("/")) {
    if (part === "..") parts.pop()
    else if (part && part !== ".") parts.push(part)
  }
  const path = prefix.replace(/\/?$/, "/") + parts.join("/")
  return prefix === "/" ? path : path.toLowerCase()
}

function classifyDestructiveDeleteCommand(
  command: string,
  options: WorkspaceCommandRiskOptions,
): WorkspaceCommandPolicyDecision | null {
  const tokens = tokenizeShellCommand(command)
  for (let index = 0; index < tokens.length; index += 1) {
    const token = normalizeShellToken(tokens[index])
    if (!isDeleteCommandToken(token)) continue
    const segment = collectCommandSegment(tokens, index)
    const analysis = analyzeDeleteSegment(segment, options)
    if (analysis) return analysis
  }
  return null
}

function analyzeDeleteSegment(
  segment: string[],
  options: WorkspaceCommandRiskOptions,
): WorkspaceCommandPolicyDecision | null {
  const normalizedTokens = segment.map(normalizeShellToken).filter(Boolean)
  const command = normalizedTokens[0] || ""
  if (!isDeleteCommandToken(command)) return null

  const hasRecursiveFlag = normalizedTokens.some(isRecursiveDeleteFlag)
  const hasForceFlag = normalizedTokens.some(isForceDeleteFlag)
  const hasCmdDeleteFlag = normalizedTokens.some((token) => token === "/s" || token === "/q" || token === "/f")
  const destructiveFlags = hasRecursiveFlag || hasForceFlag || hasCmdDeleteFlag
  const targets = extractDeleteTargets(normalizedTokens)

  if (destructiveFlags && targets.length === 0) {
    return {
      risk: "approval_required",
      reason: "Destructive delete command has no statically classifiable target; explicit approval is required.",
    }
  }

  for (const target of targets) {
    const targetRisk = classifyDeleteTarget(target, options)
    if (targetRisk === "blocked") {
      return {
        risk: "blocked",
        reason: "Recursive or forced delete targets an absolute, home, workspace root, or outside-workspace path.",
      }
    }
    if (targetRisk === "approval_required") {
      return {
        risk: "approval_required",
        reason: "Destructive delete target is ambiguous; explicit approval is required before execution.",
      }
    }
  }

  if (!destructiveFlags && targets.some((target) => classifyDeleteTarget(target, options) !== "allow")) {
    return {
      risk: "approval_required",
      reason: "Delete command targets a sensitive or ambiguous path; explicit approval is required.",
    }
  }

  return null
}

function classifyDestructiveSystemCommand(command: string): WorkspaceCommandPolicyDecision | null {
  const tokens = tokenizeShellCommand(command)
  for (let index = 0; index < tokens.length; index += 1) {
    const commandName = normalizeSystemCommandName(tokens[index])
    const segment = collectCommandSegment(tokens, index)

    if (/^mkfs(?:\.|$)/i.test(commandName) && !isReadOnlySystemCommandProbe(segment)) {
      return {
        risk: "blocked",
        reason: "Filesystem formatting commands are blocked.",
      }
    }

    if (commandName === "dd" && hasRawDeviceOutputTarget(segment)) {
      return {
        risk: "blocked",
        reason: "Raw-device writes are blocked.",
      }
    }

    if (commandName === "chmod" && hasDangerousPermissionChange(segment)) {
      return {
        risk: "blocked",
        reason: "Broad permission changes to absolute or outside-workspace paths are blocked.",
      }
    }
  }
  return null
}

function classifyDestructiveEvalCommand(
  command: string,
  options: WorkspaceCommandRiskOptions,
): WorkspaceCommandPolicyDecision | null {
  const tokens = tokenizeShellCommand(command)
  for (let index = 0; index < tokens.length; index += 1) {
    const commandName = normalizeSystemCommandName(tokens[index])
    if (commandName !== "eval" && commandName !== "iex" && commandName !== "invoke-expression") continue
    const segment = collectCommandSegment(tokens, index)
    const payload = segment.slice(1).join(" ").trim()
    if (!payload) continue
    const nestedDecision = classifyDestructiveDeleteCommand(payload, options) ||
      classifyDestructiveSystemCommand(payload)
    if (nestedDecision?.risk === "blocked") {
      return {
        risk: "blocked",
        reason: "Expression evaluation wraps a destructive command.",
      }
    }
  }
  return null
}

function normalizeSystemCommandName(token: string) {
  const normalized = normalizeShellToken(token)
  const leaf = normalized.split(/[\\/]/).pop() || normalized
  return leaf.replace(/\.(?:exe|cmd|bat|ps1)$/, "")
}

function isReadOnlySystemCommandProbe(segment: string[]) {
  return segment.slice(1).every((token) => {
    const normalized = normalizeShellToken(token)
    return normalized === "--help" || normalized === "-h" || normalized === "--version" || normalized === "-v"
  })
}

function hasRawDeviceOutputTarget(segment: string[]) {
  for (let index = 1; index < segment.length; index += 1) {
    const token = normalizeShellToken(segment[index])
    if (token === "of") {
      const target = segment[index + 1]
      if (target && isRawDeviceTarget(target)) return true
      continue
    }
    const match = /^of=(.+)$/i.exec(token)
    if (match && isRawDeviceTarget(match[1])) return true
  }
  return false
}

function isRawDeviceTarget(target: string) {
  const normalized = normalizeShellToken(target)
  return normalized === "/dev" ||
    normalized.startsWith("/dev/") ||
    normalized.startsWith("\\\\.\\physicaldrive")
}

function hasDangerousPermissionChange(segment: string[]) {
  let modeIndex = -1
  for (let index = 1; index < segment.length; index += 1) {
    const token = normalizeShellToken(segment[index])
    if (isBroadWritePermissionMode(token)) {
      modeIndex = index
      break
    }
  }
  if (modeIndex < 0) return false
  return segment
    .slice(modeIndex + 1)
    .filter((token) => !normalizeShellToken(token).startsWith("-"))
    .some((target) => classifyDeleteTarget(target, {}) === "blocked")
}

function isBroadWritePermissionMode(mode: string) {
  const octal = /^(?:0o?)?([0-7]{3,4})$/i.exec(mode)
  if (octal) {
    const permissionDigits = octal[1].slice(-3)
    return (Number(permissionDigits[1]) & 2) !== 0 || (Number(permissionDigits[2]) & 2) !== 0
  }
  return /^(?:a|ugo|go|g|o)[+=][rwxXst]*w[rwxXst]*$/i.test(mode)
}

function tokenizeShellCommand(command: string) {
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
    if (char === "$" && command[index + 1] === "(") {
      if (current) {
        tokens.push(current)
        current = ""
      }
      tokens.push("$(")
      index += 1
      continue
    }
    if (char === ")" || char === "`") {
      if (current) {
        tokens.push(current)
        current = ""
      }
      tokens.push(char)
      continue
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current)
        current = ""
      }
      if (char === "\n") tokens.push(";")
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
    current += char
  }
  if (current) tokens.push(current)
  return tokens
}

function collectCommandSegment(tokens: string[], commandIndex: number) {
  const segment: string[] = []
  for (let index = commandIndex; index < tokens.length; index += 1) {
    if (isShellCommandSeparator(tokens[index])) break
    segment.push(tokens[index])
  }
  return segment
}

function isShellCommandSeparator(token: string) {
  return token === ";" ||
    token === "|" ||
    token === "&&" ||
    token === "||" ||
    token === "$(" ||
    token === ")" ||
    token === "`"
}

/**
 * Decoration only: the leading `&` of a call operator and the quotes the
 * tokenizer did not already consume. Case is a property of the path on the disk,
 * so it is stripped exactly once, in `normalizeShellToken`, and only for the
 * comparisons that are case-insensitive by nature (command names and flags).
 */
function stripShellToken(token: string) {
  return token
    .trim()
    .replace(/^&+/, "")
    .replace(/^["']|["']$/g, "")
}

function normalizeShellToken(token: string) {
  return stripShellToken(token).toLowerCase()
}

function isDeleteCommandToken(token: string) {
  return token === "remove-item" ||
    token === "remove-item.exe" ||
    token === "ri" ||
    token === "ri.exe" ||
    token === "rm" ||
    token === "rm.exe" ||
    token === "rmdir" ||
    token === "rmdir.exe" ||
    token === "rd" ||
    token === "rd.exe" ||
    token === "del" ||
    token === "del.exe" ||
    token === "erase" ||
    token === "erase.exe"
}

function isRecursiveDeleteFlag(token: string) {
  if (token === "-recurse" || token === "--recursive" || token === "/s") return true
  if (/^-[a-z]+$/i.test(token)) return token.slice(1).includes("r")
  return false
}

/**
 * `isRecursiveDeleteFlag` is deliberately loose: for a RISK decision, reading
 * `-Force` as "contains an r, assume recursive" only ever errs toward asking the
 * user, and its answer is pinned. The scan cannot borrow that looseness in the
 * other direction — it decides which trees get WALKED, and walking `./dist`
 * because `-Force` has an "r" in it is a scan of the wrong thing. PowerShell's
 * long parameter names are not short-flag bundles, so only a short run counts.
 */
function isExplicitRecursiveDeleteFlag(token: string) {
  if (token === "-recurse" || token === "--recursive" || token === "/s") return true
  if (token.startsWith("--")) return false
  return /^-[a-z]{1,4}$/i.test(token) && token.slice(1).includes("r")
}

function isForceDeleteFlag(token: string) {
  if (token === "-force" || token === "--force" || token === "/f" || token === "/q") return true
  if (/^-[a-z]+$/i.test(token)) return token.slice(1).includes("f")
  return false
}

/**
 * `tokens` decides (normalized, lower-cased); `valueTokens` supplies what is
 * returned, position for position. They are the same array for the risk
 * classifier, which only compares targets against path shapes, and differ for
 * `extractWorkspaceRecursiveDeleteTargets`, which hands the target to the
 * filesystem and must not have flattened its case on the way.
 */
function extractDeleteTargets(tokens: string[], valueTokens: string[] = tokens) {
  const targets: string[] = []
  const namedPathParameters = new Set(["-path", "-literalpath", "-literal-path"])
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (!token || token === "--") continue
    const inlineNamedPath = parseInlineNamedPathParameter(token)
    if (inlineNamedPath !== null) {
      if (inlineNamedPath) {
        targets.push(parseInlineNamedPathParameter(valueTokens[index] ?? token) || inlineNamedPath)
      }
      continue
    }
    if (namedPathParameters.has(token)) {
      const next = tokens[index + 1]
      if (next && !isShellCommandSeparator(next)) {
        targets.push(valueTokens[index + 1] ?? next)
        index += 1
      }
      continue
    }
    if (isRecursiveDeleteFlag(token) || isForceDeleteFlag(token)) continue
    if (token.startsWith("-") || isCmdDeleteOptionFlag(token)) continue
    targets.push(valueTokens[index] ?? token)
  }
  return targets
}

function isCmdDeleteOptionFlag(token: string) {
  return token === "/s" || token === "/q" || token === "/f"
}

function parseInlineNamedPathParameter(token: string) {
  const match = /^-(?:literal-?path|path)(?::|=)(.*)$/i.exec(token)
  return match ? match[1] || "" : null
}

function classifyDeleteTarget(
  target: string,
  options: WorkspaceCommandRiskOptions,
): WorkspaceCommandRisk {
  const normalizedTarget = target.trim().replace(/^["']|["']$/g, "")
  const lowerTarget = normalizedTarget.toLowerCase()
  if (!normalizedTarget) return "approval_required"
  if (lowerTarget === "." || lowerTarget === ".\\" || lowerTarget === "./") return "blocked"
  if (lowerTarget === "*" || lowerTarget === ".\\*" || lowerTarget === "./*") return "approval_required"
  if (isHomeReferenceTarget(lowerTarget) || isAbsoluteTarget(normalizedTarget)) return "blocked"
  if (targetLeavesWorkspace(lowerTarget, options)) return "blocked"
  if (/[${}%]/.test(normalizedTarget)) return "approval_required"
  return "allow"
}

function isAbsoluteTarget(target: string) {
  return /^[a-z]:[\\/]/i.test(target) ||
    /^\\/.test(target) ||
    target.startsWith("/")
}

function isHomeReferenceTarget(target: string) {
  return target === "~" ||
    target.startsWith("~/") ||
    target.startsWith("~\\") ||
    target.startsWith("%userprofile%") ||
    target.startsWith("%home%") ||
    target.startsWith("$home") ||
    target.startsWith("${home}") ||
    target.startsWith("$env:userprofile") ||
    target.startsWith("$env:home")
}

function targetLeavesWorkspace(
  target: string,
  options: WorkspaceCommandRiskOptions,
) {
  if (options.isTargetOutsideWorkspace) {
    return options.isTargetOutsideWorkspace(target, options)
  }
  const segments = target.split(/[\\/]+/).filter(Boolean)
  return segments.includes("..")
}
