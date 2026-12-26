import type { Html, Nodes, PhrasingContent, Root, Text } from "mdast"
import { decodeString } from "micromark-util-decode-string"
import { buildCodevalancheStudioFileRoute } from "./codevalancheStudioFileRoute.ts"
import { RELATIVE_WORKSPACE_PATH, URL_TRAILING_PUNCTUATION, repairCommonUtf8Mojibake, resolveWorkspacePathHref } from "./chatMessageMarkdown.ts"
import { retranslateCodevalancheStudioLegacyRunStatusLine } from "./codevalancheStudioLegacyRunStatusCopy.ts"
import { measureCodevalancheTranscriptRender } from "./transcript/renderTiming.ts"
import { readArtifactLink } from "../../../lib/codevalanche/workspace/codevalanchePageLink.ts"

export type { Html, Nodes, Root }

type ProseOptions = { workspaceId: string; conversationId?: string | null; runtimeWrittenTranscript?: boolean }

/** Transform the renderer's parsed prose; code nodes and their raw EOLs are untouched. */
export function remarkCodevalancheAssistantProse(options: ProseOptions) {
  return (tree: Root, file: { value: unknown }) => measureCodevalancheTranscriptRender("markdownFormat", () => {
    const source = String(file.value)
    const lines = source.split(/\r?\n/)
    let finalSectionLine = 0
    let sawContent = false
    for (let index = lines.length - 1; index > 0; index -= 1) {
      if (lines[index].trim()) sawContent = true
      else if (sawContent) {
        finalSectionLine = index + 1
        break
      }
    }
    const pending: { node: Nodes; insideLink: boolean }[] = [{ node: tree, insideLink: false }]
    while (pending.length) {
      const { node, insideLink } = pending.pop()!
      if (node.type === "code" || node.type === "inlineCode") continue
      if (node.type === "link") {
        const href = resolveWorkspacePathHref(node.url, options.workspaceId, options.conversationId ?? null)
        if (href) {
          // The route opens the file; the line it pointed at (`#L42`, `:42`)
          // stays with the link so the label can say "(line 42)".
          const line = /#L(\d+)(?:C\d+)?(?:-L?\d+)?$/u.exec(node.url)?.[1] ?? /:(\d+)(?::\d+)?$/u.exec(node.url.replace(/[?#].*$/u, ""))?.[1]
          if (line) node.data = { ...node.data, hProperties: { ...node.data?.hProperties, dataCvLine: line } }
          node.url = href
        }
      }
      if (!("children" in node)) continue
      const children = node.children
      for (let index = children.length - 1; index >= 0; index -= 1) {
        const child = children[index]
        if (child.type !== "text") {
          pending.push({ node: child, insideLink: insideLink || node.type === "link" || node.type === "linkReference" })
          continue
        }
        const projection = projectParsedProseText(child, source, lines, options, finalSectionLine)
        child.value = projection.value
        if (!insideLink && node.type !== "link" && node.type !== "linkReference") {
          children.splice(index, 1, ...linkifyProseText(child, options, projection.slices))
        }
      }
    }
    return tree
  })
}

type SourceTextSlice = { raw: string; value: string; valueStart: number }

function decodeProseSource(value: string): string {
  return decodeString(value)
}

function projectParsedProseText(node: Text, source: string, sourceLines: string[], options: ProseOptions, finalSectionLine: number): { value: string; slices: SourceTextSlice[] } {
  const start = node.position?.start.offset
  const end = node.position?.end.offset
  if (start === undefined || end === undefined) return { value: node.value, slices: [] }
  const rawParts = source.slice(start, end).split(/(\r?\n)/)
  const firstLine = (node.position?.start.line ?? 1) - 1
  const projected: string[] = []
  const slices: SourceTextSlice[] = []
  let valueOffset = 0
  let valueStart = 0
  for (let index = 0; index < rawParts.length; index += 2) {
    const raw = rawParts[index]
    const decoded = decodeProseSource(raw)
    // Entity-origin newlines belong to this physical source slice. Normalize
    // only the physical separator; never erase a decoded numeric CR/LF value.
    let lineEnd = valueOffset
    for (let count = (decoded.match(/\n/g)?.length ?? 0); count > 0; count -= 1) {
      const next = node.value.indexOf("\n", lineEnd)
      lineEnd = next < 0 ? node.value.length : next + 1
    }
    const nextBreak = rawParts[index + 1] ? node.value.indexOf("\n", lineEnd) : -1
    const originalEnd = nextBreak < 0 ? node.value.length : nextBreak
    let original = node.value.slice(valueOffset, originalEnd)
    if (rawParts[index + 1] === "\r\n" && original.endsWith("\r")) original = original.slice(0, -1)
    valueOffset = nextBreak < 0 ? node.value.length : nextBreak + 1
    let value = original
    let projectedRaw = raw
    if (decoded.endsWith(original)) {
      const margin = decoded.length - original.length
      projectedRaw = repairCommonUtf8Mojibake(raw)
      value = decodeProseSource(projectedRaw).slice(margin)
      if (sourceLines[firstLine + index / 2]?.trim() === value.trim()) {
        const scope = { runtimeWritten: options.runtimeWrittenTranscript === true && firstLine + index / 2 >= finalSectionLine }
        value = retranslateCodevalancheStudioLegacyRunStatusLine(value, scope)
        projectedRaw = retranslateCodevalancheStudioLegacyRunStatusLine(projectedRaw, scope)
      }
      slices.push({ raw: projectedRaw, value, valueStart })
    }
    projected.push(value)
    valueStart += value.length + 1
  }
  return { value: projected.join("\n"), slices }
}
function linkifyProseText(node: Text, options: ProseOptions, slices: SourceTextSlice[]): PhrasingContent[] {
  const value = node.value
  const matches: { start: number; end: number; text: string; url: string }[] = []
  for (const match of value.matchAll(/codevalanche:\/\/(?:page|board)\/[\w?=&%/#-]+/gu)) {
    if (readArtifactLink(match[0])) matches.push({ start: match.index, end: match.index + match[0].length, text: match[0], url: match[0] })
  }
  // CommonMark has already consumed escapes in a text node. The legacy angle
  // path label used the original source; its destination used Markdown escapes.
  for (const slice of slices) {
    const decoded = decodeProseSource(slice.raw)
    if (!decoded.endsWith(slice.value)) continue
    const margin = decoded.length - slice.value.length
    let rawCursor = 0
    let decodedCursor = 0
    for (const match of slice.raw.matchAll(/<([^<>\r\n]+)>/g)) {
      let slashes = 0
      for (let index = match.index - 1; index >= 0 && slice.raw[index] === "\\"; index -= 1) slashes += 1
      const escapedOpening = slashes % 2 === 1
      const angleStart = match.index - (escapedOpening ? 1 : 0)
      // Keep an escape and its opener in the same decoder call. Splitting that
      // pair would create a phantom decoded backslash and shift later paths.
      decodedCursor += decodeProseSource(slice.raw.slice(rawCursor, angleStart)).length
      const renderedAngle = decodeProseSource(slice.raw.slice(angleStart, match.index + match[0].length))
      const start = slice.valueStart + decodedCursor - margin
      const target = match[1]
      const escapedClosing = (target.match(/\\+$/)?.[0].length ?? 0) % 2 === 1
      if (!escapedOpening && !escapedClosing && start >= slice.valueStart && /^(?:\/?[a-z]:[\\/]|\\\\)/i.test(target)
        && value.slice(start, start + renderedAngle.length) === renderedAngle) {
        matches.push({ start, end: start + renderedAngle.length, text: decodeString(target.replace(/([\\[\]])/g, "\\$1")), url: decodeString(target) })
      }
      decodedCursor += renderedAngle.length
      rawCursor = match.index + match[0].length
    }
  }
  for (const match of value.matchAll(RELATIVE_WORKSPACE_PATH)) {
    const start = match.index + match[1].length
    matches.push({ start, end: start + match[2].length + match[3].length, text: match[2] + match[3],
      url: buildCodevalancheStudioFileRoute({ workspaceId: options.workspaceId, conversationId: options.conversationId ?? null, path: match[2].replace(/^\.?\//, ""), tab: "code" }) })
  }
  for (const match of value.matchAll(/(^|[\s(])(https?:\/\/[^\s)]+)/g)) {
    const start = match.index + match[1].length
    let end = match[2].length
    while (end > 0 && URL_TRAILING_PUNCTUATION.has(match[2][end - 1])) end -= 1
    const text = match[2].slice(0, end)
    matches.push({ start, end: start + text.length, text, url: text })
  }
  matches.sort((left, right) => left.start - right.start || right.end - left.end)
  const output: PhrasingContent[] = []
  let copiedThrough = 0
  for (const match of matches) {
    if (match.start < copiedThrough) continue
    if (match.start > copiedThrough) output.push({ type: "text", value: value.slice(copiedThrough, match.start) })
    output.push({ type: "link", url: match.url, children: [{ type: "text", value: match.text }] })
    copiedThrough = match.end
  }
  if (copiedThrough < value.length || output.length === 0) output.push({ type: "text", value: value.slice(copiedThrough) })
  return output
}
