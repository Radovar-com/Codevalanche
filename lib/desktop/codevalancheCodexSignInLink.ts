/**
 * The one rule for the Codex sign-in link Codevalanche opens or shows.
 *
 * Codex answers a sign-in with the ChatGPT authorize page it opened. Only that
 * page, whole and without whitespace, is ever opened on Codex's behalf or shown
 * to be copied: Settings, the first-run walk and the Linux link fallback all
 * read it through this function, so the rule cannot drift between them.
 */
export function readCodevalancheCodexSignInLink(value: unknown): string | null {
  return typeof value === "string" && /^https:\/\/auth\.openai\.com\/oauth\/authorize\?[^\s]+$/u.test(value) ? value : null
}
