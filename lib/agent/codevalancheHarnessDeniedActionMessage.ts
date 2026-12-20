/** The words Codevalanche sent before #109; journals written then still carry them. */
const CODEVALANCHE_HARNESS_DENIED_ACTION_MESSAGE = "The user denied this action in Codevalanche."

/** Claude Code's own rejection prefixes (its UI tests `startsWith` the same way),
 * with or without the person's feedback after them, and the legacy words. */
export function isCodevalancheHarnessDeniedActionText(text: string | null | undefined) {
  const value = text?.trim() ?? ""
  return value.startsWith("The user doesn't want to proceed with this tool use.")
    || value.startsWith("Permission for this tool use was denied.")
    || value.endsWith(CODEVALANCHE_HARNESS_DENIED_ACTION_MESSAGE)
}
