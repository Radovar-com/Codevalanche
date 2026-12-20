/**
 * A conversation's copyable link (30 Oct 2026, owner: "copy an id and give it
 * to the agent, like in Codex").
 *
 * One spelling, `codevalanche://conversation/<id>`, used everywhere a person
 * or an agent names another conversation: the menu's "Copy chat link", the
 * peer tools' answers, and the line a message leaves in both chats. A person
 * pastes it into any chat; the agent hands it to `codevalanche_send_message`
 * or `codevalanche_read_task` as is. The markdown form carries the title so a
 * chat shows a name, never a raw id.
 *
 * Reading is lenient (a bare id, the link, the markdown link, or a pasted line
 * that holds one of them); the id itself is still checked against the
 * project's real conversations by the caller. A link names a conversation, it
 * never grants anything.
 */

export const CODEVALANCHE_CONVERSATION_LINK_PREFIX = "codevalanche://conversation/"

const ID = "[A-Za-z0-9][A-Za-z0-9_-]{0,159}"
const LINK = new RegExp(`codevalanche://conversation/(${ID})`, "u")
const BARE = new RegExp(`^${ID}$`, "u")

export function formatCodevalancheConversationLink(conversationId: string): string {
  return `${CODEVALANCHE_CONVERSATION_LINK_PREFIX}${conversationId}`
}

/** `[title](codevalanche://conversation/<id>)`, with the title's brackets kept from closing the label. */
export function formatCodevalancheConversationMarkdownLink(input: { conversationId: string; title?: string | null }): string {
  const title = (input.title?.trim() || input.conversationId).replace(/[[\]\r\n]+/gu, " ").trim()
  return `[${title}](${formatCodevalancheConversationLink(input.conversationId)})`
}

/** The conversation id a reference names, or null when it names none. */
export function readCodevalancheConversationReference(value: unknown): string | null {
  if (typeof value !== "string") return null
  const text = value.trim()
  if (!text || text.length > 2_000) return null
  const linked = LINK.exec(text)
  if (linked) return linked[1]!
  return BARE.test(text) ? text : null
}

const MARKDOWN_LINK = new RegExp(`\\[([^\\]\\r\\n]{1,200})\\]\\(codevalanche://conversation/(${ID})/?\\)`, "gu")

/** Text cut around its conversation links, so a person's message shows a chip and never the id. */
export function splitCodevalancheConversationLinks(text: string): Array<string | { title: string; conversationId: string }> {
  const parts: Array<string | { title: string; conversationId: string }> = []
  let cursor = 0
  for (const match of text.matchAll(MARKDOWN_LINK)) {
    if (match.index > cursor) parts.push(text.slice(cursor, match.index))
    parts.push({ title: match[1]!.trim(), conversationId: match[2]! })
    cursor = match.index + match[0].length
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts
}

/** The link a pasted text IS, whole: pasted words around a link stay words. */
export function readCodevalancheConversationPaste(text: string): { title: string; conversationId: string } | null {
  const parts = splitCodevalancheConversationLinks(text.trim())
  return parts.length === 1 && typeof parts[0] !== "string" ? parts[0]! : null
}

/** The id a `codevalanche://conversation/<id>` href opens, for the chat's link handler. */
export function readCodevalancheConversationLinkHref(href: unknown): string | null {
  if (typeof href !== "string" || !href.startsWith(CODEVALANCHE_CONVERSATION_LINK_PREFIX)) return null
  const match = new RegExp(`^codevalanche://conversation/(${ID})/?$`, "u").exec(href.trim())
  return match ? match[1]! : null
}
