const CODEVALANCHE_DESKTOP_CODEX_RUNTIME_UNAVAILABLE_MESSAGE =
  "The Codex runtime included with Codevalanche is unavailable; update or reinstall Codevalanche"

export function sanitizeCodevalancheDesktopCodexRuntimeError(
  value: unknown,
  input: {
    readonly fallbackMessage?: string
    readonly allowedMessages?: ReadonlySet<string>
  } = {},
): string {
  const raw = typeof value === "string"
    ? value.trim()
    : value instanceof Error
      ? value.message.trim()
      : ""
  const fallback = input.fallbackMessage || CODEVALANCHE_DESKTOP_CODEX_RUNTIME_UNAVAILABLE_MESSAGE
  if (!raw) return fallback
  if (input.allowedMessages?.has(raw)) return raw
  if (/npm\s+install|@latest|reinstall\s+codex|missing\s+optional\s+dependency/iu.test(raw)) {
    return CODEVALANCHE_DESKTOP_CODEX_RUNTIME_UNAVAILABLE_MESSAGE
  }
  if (input.fallbackMessage) return input.fallbackMessage.replace(/\s+/gu, " ").slice(0, 240)
  return raw.replace(/\s+/gu, " ").slice(0, 240)
}
