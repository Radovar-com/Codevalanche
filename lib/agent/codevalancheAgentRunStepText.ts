import { redactCodevalancheAgentStudioProjectionText } from "./codevalancheAgentStudioProjectionRedaction.ts"
import { redactCodevalancheDesktopTerminalText } from "../desktop/codevalancheDesktopTerminalRedaction.ts"

// Built from raw text, as `codevalancheAgentErrorPresentation.ts` builds its
// own: terminal output is exactly where control characters are expected.
export const ANSI_ESCAPE_PATTERN = new RegExp(String.raw`\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]`, "gu")

export const CONTROL_CHARACTER_PATTERN = new RegExp(String.raw`[\x00-\x08\x0b-\x1f\x7f]`, "gu")

// ── text ─────────────────────────────────────────────────────────────────

export { redactStepText as redactCodevalancheAgentRunStepText }

/** The product's display redaction for tool text: the studio projection's, then the terminal's. */
export function redactStepText(text: string): string {
  const quoted = text.matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g)
  let output = ""
  let copiedUntil = 0
  // A quoted search such as `grep "API_KEY=" file` has no assignment value.
  // Keep that empty search intact; apply the existing display policies to
  // every surrounding segment, including nonempty assignments in the command.
  for (;;) {
    const { value: match } = quoted.next()
    if (match) {
      if (!/^(["'])[A-Z][A-Z0-9_]*\s*=\1$/i.test(match[0])) continue
      // A quoted value after another assignment is still that assignment's
      // value, even when its literal text happens to be `API_KEY=`.
      let before = match.index - 1
      while (before >= 0 && /\s/.test(text[before]!)) before--
      if (text[before] === "=") continue
    }
    const part = text.slice(copiedUntil, match?.index ?? text.length)
    output += redactCodevalancheDesktopTerminalText(redactCodevalancheAgentStudioProjectionText(part))
    if (!match) return output
    output += match[0]
    copiedUntil = match.index + match[0].length
  }
}

/**
 * Lane D3: the agent's own words between steps, as they were written (the
 * project root is NOT taken out: the running turn showed them this way), with
 * the same secret redaction every step text gets, bounded.
 */
export function presentNarrationText(text: string, limit: number): string {
  const clean = text
    .replace(/\r\n?/gu, "\n")
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(CONTROL_CHARACTER_PATTERN, "")
    .trim()
  return boundProse(redactStepText(clean), limit)
}

/** Lane D3: a subagent's task or result, like a step's output: root taken out, redacted, bounded. */
export function presentStepProse(text: string | null, rootPattern: RegExp | null, limit: number): string | null {
  if (!text) return null
  const clean = stripRoot(text.replace(/\r\n?/gu, "\n"), rootPattern)
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(CONTROL_CHARACTER_PATTERN, "")
    .trim()
  return clean ? boundProse(redactStepText(clean), limit) : null
}

function boundProse(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text
}

export function sanitizeLabel(text: string, rootPattern: RegExp | null, limit: number): string {
  const single = stripRoot(text, rootPattern)
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(/\s+/gu, " ")
    .trim()
  return boundProse(redactStepText(single), limit)
}

export function stripRoot(text: string, rootPattern: RegExp | null): string {
  if (!rootPattern || !text) return text
  rootPattern.lastIndex = 0
  return text.replace(rootPattern, (match) => /[\\/]$/u.test(match) ? "" : ".")
}

export function normalizeWorkspaceRoot(root: string | null): string | null {
  const trimmed = root?.trim() ?? ""
  if (!trimmed) return null
  const normalized = trimmed.replace(/\\/gu, "/").replace(/\/+$/u, "")
  return normalized || null
}

/** The project root inside free text (a command, an output line), with either separator. */
export function buildRootPattern(root: string | null): RegExp | null {
  if (!root) return null
  const parts = root.split("/").filter(Boolean)
  if (parts.length === 0) return null
  const separator = String.raw`[\\/]+`
  const body = parts.map(escapeRegExp).join(separator)
  const leading = root.startsWith("/") ? separator : ""
  return new RegExp(`${leading}${body}(?:${separator}|(?=["'\`\\s)]|$))`, "giu")
}

/** A path as the project sees it: relative to its root, with forward slashes. */
export function toProjectRelativePath(path: string, root: string | null | undefined): string {
  const value = path.trim()
  if (!value) return ""
  const normalized = value.replace(/\\/gu, "/")
  const base = normalizeWorkspaceRoot(root ?? null)
  if (!base) return normalized
  const lowerPath = normalized.toLowerCase()
  const lowerRoot = base.toLowerCase()
  if (lowerPath === lowerRoot) return "."
  if (lowerPath.startsWith(`${lowerRoot}/`)) return normalized.slice(base.length + 1)
  return normalized
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
}

export function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const value of values) {
    if (!value || seen.has(value)) continue
    seen.add(value)
    unique.push(value)
  }
  return unique
}

export function normalizeKey(value: string): string {
  return value.replace(/[_\s-]/gu, "").toLowerCase()
}

export function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

export function readFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

export function readInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null
}

export function readTimestampMs(value: unknown): number | null {
  if (typeof value !== "string" || !value) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function parseJsonRecord(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown
    return isRecord(parsed) ? parsed : null
  } catch {
    // A line the journal's redaction cut in half, or not JSON at all.
    return null
  }
}

/** #141: Codex's context reading (`last.totalTokens`) from its token-usage line, as the meter reads it. */
export function readCodexContextTokens(content: string): number | null {
  const usage = parseJsonRecord(content)?.raw
  const tokenUsage = isRecord(usage) && isRecord(usage.tokenUsage) ? usage.tokenUsage : null
  const last = tokenUsage && isRecord(tokenUsage.last) ? tokenUsage.last : null
  const total = last ? last.totalTokens ?? last.total_tokens : null
  return Number.isSafeInteger(total) && (total as number) > 0 ? total as number : null
}
