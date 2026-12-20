/**
 * The advisory Projects context travels AFTER the words of the turn, in a block that names itself.
 * The person's own words (and the lines of a delivery) stay first, plain and readable; the JSON is
 * data for the agent beside them. The tag names are identifiers, not prose, so they read the same
 * in every language.
 */
const PROJECTS_CONTEXT_BLOCK_OPEN = "<projects_context>"
const PROJECTS_CONTEXT_BLOCK_CLOSE = "</projects_context>"

export function projectsContextBlock(contextJson: string): string {
  return `${PROJECTS_CONTEXT_BLOCK_OPEN}\n${contextJson}\n${PROJECTS_CONTEXT_BLOCK_CLOSE}`
}

/** `lead` is everything before the final context block. Null when the text does not end in one. */
export function splitProjectsContextBlock(text: string): { lead: string; contextJson: string } | null {
  if (!text.endsWith(`\n${PROJECTS_CONTEXT_BLOCK_CLOSE}`)) return null
  const open = text.lastIndexOf(`${PROJECTS_CONTEXT_BLOCK_OPEN}\n`)
  if (open < 0 || (open > 0 && text[open - 1] !== "\n")) return null
  const contextJson = text.slice(open + PROJECTS_CONTEXT_BLOCK_OPEN.length + 1, text.length - PROJECTS_CONTEXT_BLOCK_CLOSE.length - 1)
  return { lead: text.slice(0, open).replace(/\s+$/u, ""), contextJson }
}
