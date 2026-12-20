/**
 * Figma links, as the Figma tab of the in-app browser reads them (22 Oct 2026).
 *
 * The Figma tab shows figma.com itself; which file and which frame the person
 * is on comes only from the address the tab committed
 * (`figma.com/design/<fileKey>/<name>?node-id=<id>`), which Figma changes as
 * the selection changes. Nothing here reads the page. The file key and the
 * node id are for the agent's Figma tools, never for the person's eyes: what
 * the person sees is the file name (from the tab title) and the frame.
 *
 * Only https on figma.com or a subdomain of it is a Figma link; a look-alike
 * host such as `figma.com.evil.test` or `evilfigma.com` is not.
 */

type CodevalancheFigmaLinkKind = "design" | "file" | "proto"

export type CodevalancheFigmaLink = {
  readonly kind: CodevalancheFigmaLinkKind
  readonly fileKey: string
  /** Figma's node id in its API form ("12:34"), or null when no frame is selected. */
  readonly nodeId: string | null
  /** The file name from the address (dashes as spaces); the tab title is preferred. */
  readonly slugName: string
  /** The link the agent receives: the file, and the frame when there is one. Nothing else. */
  readonly canonicalUrl: string
}

const FIGMA_LINK_KINDS: ReadonlySet<string> = new Set(["design", "file", "proto"])
const FIGMA_FILE_KEY = /^[A-Za-z0-9]{10,128}$/
const FIGMA_NODE_ID = /^(\d{1,12})[:-](\d{1,12})$/

/** True for https://figma.com and https://<sub>.figma.com addresses only. */
export function isCodevalancheFigmaHostUrl(url: string | null | undefined): boolean {
  const parsed = parseHttpsUrl(url)
  return parsed !== null && isFigmaHostname(parsed.hostname)
}

/**
 * A design, file or prototype link, or null. `branch/<branchKey>` addresses
 * name the branch as the file the agent reads.
 */
export function parseCodevalancheFigmaUrl(url: string | null | undefined): CodevalancheFigmaLink | null {
  const parsed = parseHttpsUrl(url)
  if (!parsed || !isFigmaHostname(parsed.hostname)) return null
  const segments = parsed.pathname.split("/").filter(Boolean)
  const kind = segments[0]
  if (!kind || !FIGMA_LINK_KINDS.has(kind)) return null
  let fileKey = segments[1] ?? ""
  let nameSegment = segments[2] ?? ""
  if (nameSegment === "branch" && segments[3]) {
    fileKey = segments[3]
    nameSegment = segments[4] ?? ""
  }
  if (!FIGMA_FILE_KEY.test(fileKey)) return null
  const nodeId = normalizeCodevalancheFigmaNodeId(parsed.searchParams.get("node-id"))
  const slugName = decodeSlug(nameSegment)
  const linkKind = kind as CodevalancheFigmaLinkKind
  const canonical = new URL(`https://www.figma.com/${linkKind}/${fileKey}${nameSegment ? `/${encodeURIComponent(safeDecode(nameSegment))}` : ""}`)
  if (nodeId) canonical.searchParams.set("node-id", nodeId.replace(":", "-"))
  return { kind: linkKind, fileKey, nodeId, slugName, canonicalUrl: canonical.toString() }
}

/** "12-34", "12:34" or "12%3A34" in, "12:34" out; anything else is null. */
export function normalizeCodevalancheFigmaNodeId(value: string | null | undefined): string | null {
  const match = FIGMA_NODE_ID.exec((value ?? "").trim())
  return match ? `${match[1]}:${match[2]}` : null
}

/**
 * What the person pasted into the Figma start screen, as a Figma link: a full
 * address, or one without `https://`. Null when it is not a Figma file link.
 */
export function readCodevalancheFigmaLinkInput(raw: string): CodevalancheFigmaLink | null {
  const value = raw.trim()
  if (!value || /\s/.test(value)) return null
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`
  return parseCodevalancheFigmaUrl(withScheme)
}

/**
 * The file's name as the person knows it: the tab title without Figma's own
 * " – Figma" ending, else the name in the address, else null.
 */
export function readCodevalancheFigmaFileName(input: { title: string; url: string }): string | null {
  const title = input.title.replace(/\s+[–—-]\s+Figma\s*$/u, "").trim()
  if (title && title.toLowerCase() !== "figma") return title
  const link = parseCodevalancheFigmaUrl(input.url)
  return link?.slugName || null
}

/** One selection, for "did it change": the file and the frame, never shown. */
export function buildCodevalancheFigmaSelectionKey(link: CodevalancheFigmaLink): string {
  return `${link.fileKey}\u0000${link.nodeId ?? ""}`
}

function isFigmaHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "")
  return host === "figma.com" || host.endsWith(".figma.com")
}

function parseHttpsUrl(url: string | null | undefined): URL | null {
  if (!url) return null
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) return null
    return parsed
  } catch {
    return null
  }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function decodeSlug(segment: string): string {
  return safeDecode(segment).replace(/-+/g, " ").replace(/\s+/g, " ").trim()
}
