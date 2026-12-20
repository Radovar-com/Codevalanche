// Page links have no project authority. Studio always resolves them in the project displaying the conversation.
export type PageTarget = { pageId: string; version: number | null }
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
const board = new RegExp(`^codevalanche://board/(${uuid})$`, "u")
const pageAddressPattern = `codevalanche://page/${uuid}(?:\\?v=[1-9]\\d{0,9})?`
const address = `(?:${pageAddressPattern}|codevalanche://board/${uuid})`
const whole = new RegExp(`^codevalanche://page/(${uuid})(?:\\?v=([1-9]\\d{0,9}))?$`, "u")

export function readPageLink(value: unknown): PageTarget | null {
  const match = typeof value === "string" && whole.exec(value)
  if (!match) return null
  const version = match[2] ? Number(match[2]) : null
  return version !== null && version > 0xffffffff ? null : { pageId: match[1]!, version }
}

export function readArtifactLink(value: unknown): PageTarget | { boardId: string } | null {
  const match = typeof value === "string" && board.exec(value)
  return match ? { boardId: match[1]! } : readPageLink(value)
}

export function boardAddress(boardId: string) {
  return `codevalanche://board/${boardId}`
}

export function pageAddress(pageId: string, version: number | null) {
  return `codevalanche://page/${pageId}${version === null ? "" : `?v=${version}`}`
}

/** Plain pasted links and Markdown links in a person's message both open inside Studio. */
export function splitPageLinks(text: string): Array<string | { href: string; label?: string }> {
  const pattern = new RegExp(`\\[([^\\]\\r\\n]{1,200})\\]\\((${address})\\)|(${address})(?![\\w/?#=&%-])`, "gu")
  const parts: Array<string | { href: string; label?: string }> = []
  let previous = 0
  for (const match of text.matchAll(pattern)) {
    const href = match[2] ?? match[3]!
    if (!readArtifactLink(href)) continue
    if (match.index > previous) parts.push(text.slice(previous, match.index))
    parts.push({ href, label: match[1] })
    previous = match.index + match[0].length
  }
  if (previous < text.length) parts.push(text.slice(previous))
  return parts
}
