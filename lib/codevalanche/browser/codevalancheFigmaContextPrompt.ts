import { parseCodevalancheFigmaUrl } from "./codevalancheFigmaUrl.ts"

/**
 * The Figma context a message carries to the agent (22 Oct 2026): the open
 * Figma file's address, with the selected frame's node id, and one sentence
 * telling the agent to read it through the official Figma MCP server. English
 * data like every block the agent receives (the person's own words stay in
 * their language); never a token, a cookie or anything read from figma.com's
 * page. The transcript shows it as a "Figma · <name>" line, not as these lines.
 */

const FIGMA_CONTEXT_HEADER = "[figma]"
export const CODEVALANCHE_FIGMA_CONTEXT_INSTRUCTION =
  "Read this Figma design through the Figma MCP server tools (get_design_context, get_variable_defs, get_screenshot, get_metadata), passing this URL; if those tools are not available, say that Figma must be connected in Settings > Plugins."

export type CodevalancheFigmaContext = {
  /** Canonical figma.com address, with `node-id` when a frame is selected. */
  readonly url: string
  /** The file's name, from the tab's title or the address. */
  readonly fileName: string
}

function cleanFileName(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "Figma"
}

function buildBlock(context: CodevalancheFigmaContext): string | null {
  const link = parseCodevalancheFigmaUrl(context.url)
  if (!link) return null
  return [
    FIGMA_CONTEXT_HEADER,
    `file: ${cleanFileName(context.fileName)}`,
    `url: ${link.canonicalUrl}`,
    CODEVALANCHE_FIGMA_CONTEXT_INSTRUCTION,
  ].join("\n")
}

/**
 * The message as the agent receives it: the person's words, then the Figma
 * block. A message with no words, a session command ("/compact") or a context
 * that is not a figma.com design address goes out unchanged.
 */
export function appendCodevalancheFigmaContextPrompt(message: string, context: CodevalancheFigmaContext | null): string {
  if (!context || !message.trim() || message.trimStart().startsWith("/")) return message
  if (splitCodevalancheFigmaContextPrompt(message).context) return message
  const block = buildBlock(context)
  return block ? `${message.trimEnd()}\n\n${block}` : message
}

const BLOCK_PATTERN = new RegExp(
  `\\n*${FIGMA_CONTEXT_HEADER.replace(/[[\]]/g, "\\$&")}\\nfile: ([^\\n]*)\\nurl: (\\S+)\\n${CODEVALANCHE_FIGMA_CONTEXT_INSTRUCTION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
)

/**
 * A sent message read back: the person's words without the Figma block, and
 * the Figma context it carried (null when none). Blocks after it (annotation
 * elements) stay in the message, in place.
 *
 * EVERY block is cut, not only the first (29 Oct 2026). Two follow-ups queued
 * with a Figma file open each carry their own block, and the queue folds them
 * into one turn, so a merged message can hold two. RETIRED HERE: one
 * non-global `exec` cut the first block and left the second one's English
 * lines in the person's bubble as if they had typed them. The context is the
 * first block whose address parses; a block whose address does not parse is
 * not ours and stays in the message, as before.
 */
export function splitCodevalancheFigmaContextPrompt(prompt: string): { message: string; context: CodevalancheFigmaContext | null } {
  let context: CodevalancheFigmaContext | null = null
  const message = prompt.replace(new RegExp(BLOCK_PATTERN.source, "g"), (block: string, fileName: string, url: string) => {
    const link = parseCodevalancheFigmaUrl(url)
    if (!link) return block
    context ??= { url: link.canonicalUrl, fileName: fileName.trim() || "Figma" }
    return ""
  })
  return context ? { message, context } : { message: prompt, context: null }
}

/** The chip's / transcript's label: the file name, plus the selected screen when a frame is chosen. Never an id. */
export function formatCodevalancheFigmaContextLabel(context: CodevalancheFigmaContext, selectedScreen: string): string {
  const link = parseCodevalancheFigmaUrl(context.url)
  const fileName = cleanFileName(context.fileName)
  return link?.nodeId ? `${fileName} · ${selectedScreen}` : fileName
}
