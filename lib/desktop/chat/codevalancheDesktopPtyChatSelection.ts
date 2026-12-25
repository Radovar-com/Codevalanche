import { redactCodevalancheDesktopTerminalText } from "../codevalancheDesktopTerminalRedaction.ts"

export const CODEVALANCHE_DESKTOP_PTY_CHAT_SELECTION_MAX_CHARS = 2_000

export type CodevalancheDesktopPtyChatSelection = {
  sessionId: string
  sessionLabel: string
  text: string
  prompt: string
  truncated: boolean
}

type CodevalancheDesktopPtyIdentity = {
  sessionId: string
  title: string
}

function safeMetadata(value: string, fallback: string): string {
  const cleaned = Array.from(value, (character) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127 ? " " : character
  }).join("").trim()
  return (cleaned || fallback).slice(0, 160)
}

function shortSessionId(sessionId: string): string {
  const compact = sessionId.replace(/[^A-Za-z0-9]/g, "")
  return (compact || sessionId).slice(-6)
}

export function formatCodevalancheDesktopPtySessionIdentity(
  input: CodevalancheDesktopPtyIdentity,
): string {
  const title = safeMetadata(input.title, "Terminal")
  const sessionId = safeMetadata(input.sessionId, "unknown")
  return `${title} · ${shortSessionId(sessionId)}`
}

function markdownFenceFor(text: string): string {
  const longestRun = Math.max(0, ...Array.from(text.matchAll(/`+/g), (match) => match[0].length))
  return "`".repeat(Math.max(3, longestRun + 1))
}

/** Drops the blank lines around a selection; the first line keeps its indentation, which YAML and Python read. */
function withoutBlankEdgeLines(text: string): string {
  const lines = text.split("\n")
  const first = lines.findIndex((line) => line.trim())
  const last = lines.findLastIndex((line) => line.trim())
  return first < 0 ? "" : lines.slice(first, last + 1).join("\n")
}

export function buildCodevalancheDesktopPtyChatSelection(input: {
  sessionId: string
  title: string
  selectedText: string
  lineStart?: number
  lineEnd?: number
}): CodevalancheDesktopPtyChatSelection | null {
  const sessionId = safeMetadata(input.sessionId, "")
  if (!sessionId) return null

  const normalized = withoutBlankEdgeLines(Array.from(input.selectedText.replace(/\r\n?/g, "\n"))
    .filter((character) => {
      const code = character.charCodeAt(0)
      return code === 9 || code === 10 || (code >= 32 && code !== 127)
    })
    .join(""))
  if (!normalized) return null

  const redacted = redactCodevalancheDesktopTerminalText(normalized)
  const truncated = redacted.length > CODEVALANCHE_DESKTOP_PTY_CHAT_SELECTION_MAX_CHARS
  // Keep the UTF-16 bound without passing half a valid code point to the composer.
  let end = CODEVALANCHE_DESKTOP_PTY_CHAT_SELECTION_MAX_CHARS
  const last = redacted.charCodeAt(end - 1)
  const next = redacted.charCodeAt(end)
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1
  const text = redacted.slice(0, end)
  const sessionLabel = formatCodevalancheDesktopPtySessionIdentity({
    sessionId,
    title: input.title,
  })
  const lineStart = typeof input.lineStart === "number"
    && Number.isInteger(input.lineStart)
    && input.lineStart > 0
    ? input.lineStart
    : null
  const lineEnd = typeof input.lineEnd === "number"
    && Number.isInteger(input.lineEnd)
    && input.lineEnd > 0
    ? input.lineEnd
    : null
  const lineLabel = lineStart !== null && lineEnd !== null
    ? `, lines ${Math.min(lineStart, lineEnd)}-${Math.max(lineStart, lineEnd)}`
    : ""
  const fence = markdownFenceFor(text)
  const truncationLabel = truncated
    ? `\n\n[Selection truncated to ${CODEVALANCHE_DESKTOP_PTY_CHAT_SELECTION_MAX_CHARS} characters.]`
    : ""
  const prompt = [
    `Terminal output from ${sessionLabel} (session ${sessionId}${lineLabel}):`,
    `${fence}text\n${text}\n${fence}${truncationLabel}`,
  ].join("\n\n")

  return { sessionId, sessionLabel, text, prompt, truncated }
}
