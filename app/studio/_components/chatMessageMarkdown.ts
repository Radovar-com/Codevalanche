import { fromMarkdown } from "mdast-util-from-markdown"
import { gfmFromMarkdown } from "mdast-util-gfm"
import { gfm } from "micromark-extension-gfm"
import type { Nodes } from "mdast"
import { buildCodevalancheStudioFileRoute } from "./codevalancheStudioFileRoute.ts"
import { retranslateCodevalancheStudioLegacyRunStatusCopy } from "./codevalancheStudioLegacyRunStatusCopy.ts"
import { stripCodevalancheDesktopLegacyFileSafetySection } from "../../../lib/desktop/codevalancheDesktopRunWriteOutcome.ts"
import { stripCodevalancheDesktopLegacyChangedFilesSection } from "../../../lib/desktop/codevalancheDesktopLegacyChangedFilesSection.ts"
import { hideCodevalancheAutomationDecisionLine } from "../../../lib/desktop/codevalancheDesktopAutomationDecisionLine.ts"
import { hideCodevalancheVoiceBlockMarkers, stripCodevalancheVoiceTurnInstruction } from "../../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"
import {
  buildCodevalancheFinishedMessageMemoKey,
  getCodevalancheFinishedMessageMemo,
  readCodevalancheFinishedMessageRender,
  rememberCodevalancheFinishedMessageRender,
  type CodevalancheFinishedMessageMemo,
} from "./transcript/finishedMessageMemo.ts"

// Workspace-relative file path matcher: at least one directory segment plus a
// recognized source/text extension, with an optional :line[:col] anchor. Kept
// conservative on purpose so prose ("24/7", "and/or", version strings) is never
// turned into a link.
const WORKSPACE_PATH_EXTENSIONS =
  "tsx?|jsx?|mjs|cjs|json|css|scss|sass|less|html?|md|mdx|markdown|py|go|rs|java|rb|php|sh|bash|ya?ml|toml|sql|txt|svg|vue|svelte|astro|prisma|graphql|env"
export const URL_TRAILING_PUNCTUATION = new Set(".,:;!?'\"*_~")
export const RELATIVE_WORKSPACE_PATH = new RegExp(
  String.raw`(^|[\s(\[])((?:\.{0,2}/)?(?:[\w.-]+/)+[\w.-]+\.(?:${WORKSPACE_PATH_EXTENSIONS}))(?![\w-]|\.\w)((?::\d+){0,2})`,
  "g",
)

export type AssistantSerializedDocumentLanguage = "json" | "yaml"

const AGENT_REPORT_BLOCK = /^```codevalanche-report[^\n]*\n([\s\S]*?)(?:^```[^\S\n]*$|(?![\s\S]))/gmu

/** The summary in a report's block; nothing for one still being written, or for words that are not a report. */
function reportSummary(json: string): string | undefined {
  try {
    const report = JSON.parse(json) as { summary?: unknown } | null
    return typeof report?.summary === "string" ? report.summary : undefined
  } catch {
    return undefined
  }
}

/**
 * An agent ends its answer with a block the app reads (`report.rs`): never
 * words for a reader. An answer that is only that block shows its summary.
 */
function hideCodevalancheAgentReportBlock(body: string): string {
  if (!body.includes("```codevalanche-report")) return body
  let summary = ""
  const shown = body.replace(AGENT_REPORT_BLOCK, (_block, json: string) => {
    summary = reportSummary(json) ?? summary
    return ""
  }).trimEnd()
  return shown.trim() ? shown : summary
}

/**
 * Projects durable assistant text for the settled chat surface. The durable
 * transcript retains its canonical success receipt for copy, reply, and
 * historical fidelity; only the duplicate visible footer is omitted here.
 */
export function projectAssistantMessageBodyForDisplay(
  rawBody: string,
  options: {
    streaming?: boolean
    hasRuntimeGeneratedNormalSuccessReceipt?: boolean
    /**
     * Live defect 3: the row carries the runId that wrote it (the same
     * provenance `formatAssistantMessageMarkdown` requires). Only then is the
     * retired "## Files this run deleted" section, which Codevalanche appended
     * to answers before 9 Oct 2026, hidden here -- recognised by its exact
     * generated structure, never by wording; the stored bytes are untouched.
     * What it said is shown by the run's changes card now.
     *
     * Live register #11 (lot F-D): the same provenance hides the retired
     * "## Changed files" block and the no-Git sentence under it, by their exact
     * generated structure and place (`stripCodevalancheDesktopLegacyChangedFilesSection`).
     */
    runtimeWrittenTranscript?: boolean
    /**
     * When the row was written. Live register #23 (9 Oct 2026): a row written
     * after both sections were retired cannot hold Codevalanche's copy of
     * them, so a "## Changed files" list there is the MODEL's own and stays,
     * even when it looks exactly like the retired one. Unknown: as before.
     */
    writtenAt?: string | null
  } = {},
): string {
  const stripLegacyRunSections = !options.streaming && options.runtimeWrittenTranscript === true
    && wasWrittenBeforeLegacyRunSectionsRetired(options.writtenAt)
  // A hands-free answer opens with its spoken sentence in `<voice>` markers;
  // the sentence is shown as the answer's first paragraph, the markers never.
  const shownBody = hideCodevalancheAutomationDecisionLine(
    hideCodevalancheAgentReportBlock(hideCodevalancheVoiceBlockMarkers(rawBody, options.streaming === true)), options.streaming === true)
  const body = stripLegacyRunSections
    ? stripCodevalancheDesktopLegacyFileSafetySection(shownBody)
    : shownBody
  // After the success receipt is set aside: the changed-files block is
  // recognised by what may follow it, and a receipt is not one of those.
  const withoutChangedFiles = (text: string) => stripLegacyRunSections
    ? stripCodevalancheDesktopLegacyChangedFilesSection(text)
    : text
  if (options.streaming || !options.hasRuntimeGeneratedNormalSuccessReceipt) return withoutChangedFiles(body)

  // The runtime appends the success receipt as the final section and stamps its
  // provenance separately. Use that trusted provenance and section boundary,
  // never the natural-language contents of the receipt, to hide it in chat.
  const sectionBreaks = [...body.matchAll(/\r?\n\r?\n/g)]
  const finalSectionBreak = sectionBreaks.at(-1)
  return finalSectionBreak?.index === undefined ? "" : withoutChangedFiles(body.slice(0, finalSectionBreak.index))
}

/**
 * Live register #23: the moment no Codevalanche writer appended "## Files this
 * run deleted" (defect 3) or "## Changed files" (#11) to an answer any more --
 * after EXE 0.2.8947, which retired both, was installed (9 Oct 2026, 11:50 UTC).
 */
export const CODEVALANCHE_LEGACY_RUN_SECTIONS_RETIRED_AT_MS = Date.parse("2026-10-09T12:00:00.000Z")

/** A row written before the retired sections stopped being written, or of unknown age. */
export function wasWrittenBeforeLegacyRunSectionsRetired(writtenAt: string | null | undefined): boolean {
  const at = typeof writtenAt === "string" ? Date.parse(writtenAt) : Number.NaN
  return !Number.isFinite(at) || at < CODEVALANCHE_LEGACY_RUN_SECTIONS_RETIRED_AT_MS
}

/**
 * Keeps structurally serialized output visually byte-faithful. This
 * presentation-only detector reads the response shape, not words in the user
 * prompt, so the same document is rendered identically in every language.
 */
export function resolveAssistantSerializedDocumentLanguage(
  body: string,
): AssistantSerializedDocumentLanguage | null {
  const trimmedBody = body.trim()
  if (!trimmedBody || trimmedBody.includes("```")) return null

  if (/^[{[]/.test(trimmedBody)) {
    try {
      const parsed = JSON.parse(trimmedBody)
      if (parsed !== null && typeof parsed === "object") return "json"
    } catch {
      // A JSON-looking prose response still renders as Markdown.
    }
  }

  return looksLikeStructuredYamlDocument(trimmedBody) ? "yaml" : null
}

/** Cache structural classification across finished-message remounts, never a stream. */
export function resolveFinishedAssistantSerializedDocumentLanguage(input: {
  body: string
  workspaceId: string
  conversationId: string | null
  messageId: string
  streaming?: boolean
  memo?: CodevalancheFinishedMessageMemo
}): AssistantSerializedDocumentLanguage | null {
  if (input.streaming) return resolveAssistantSerializedDocumentLanguage(input.body)
  const memo = input.memo ?? getCodevalancheFinishedMessageMemo()
  const key = buildCodevalancheFinishedMessageMemoKey({ ...input, variant: "serialized-document:v1" })
  const remembered = readCodevalancheFinishedMessageRender(memo, key)
  if (remembered === "json" || remembered === "yaml") return remembered
  if (remembered === "") return null
  const result = resolveAssistantSerializedDocumentLanguage(input.body)
  rememberCodevalancheFinishedMessageRender(memo, key, result ?? "")
  return result
}

export function formatAssistantMessageMarkdown(
  body: string,
  workspaceId: string,
  options: {
    streaming?: boolean
    conversationId?: string | null
    /**
     * True only when the transcript entry this body came from carries the runId
     * that wrote it, so its final section is known to be the runtime's own
     * status receipt rather than the assistant's prose.
     *
     * The default of false is a contract, not a convenience: this renderer must
     * never rewrite prose by vocabulary (see "assistant chat markdown preserves
     * full answers without language-specific prose rewriting"). An assistant
     * answering in Romanian writes lines byte-identical to the retired status
     * copy, and translating those would be exactly what that suite forbids.
     */
    runtimeWrittenTranscript?: boolean
  } = {},
): string {
  // Code is data even when it quotes one of our own historical status lines.
  // Protect it before prose repair, rather than only before linkification.
  const code = protectMarkdownCode(body)
  // A transcript keeps the bytes a run recorded, including status lines whose
  // copy has since been fixed. Re-rendering them here — presentation only, no
  // store is touched — is what stops a message written on 0.2.6464 from still
  // reading "Run-ul a esuat: claude_cli_external_agent_failed" today. The bare
  // failure code is re-worded for every caller, because a snake_case identifier
  // is never prose; the retired SENTENCES need declared run provenance.
  const repairedBody = retranslateCodevalancheStudioLegacyRunStatusCopy(
    repairCommonUtf8Mojibake(code.masked),
    { runtimeWritten: options.runtimeWrittenTranscript === true },
  )
  const normalized = normalizeAssistantMarkdownLines(repairedBody)

  const rendered = code.restore(linkifyAssistantMarkdown(normalized, workspaceId, options.conversationId ?? null))
  return options.streaming ? balanceStreamingMarkdown(rendered) : rendered
}

// While a response streams, the tail is often a half-written fenced code block.
// An unterminated fence makes the markdown renderer treat the rest of the message
// as one giant code block until the closing fence arrives, causing a jarring
// reflow on every chunk. Close a dangling fence so partial output renders calmly.
function balanceStreamingMarkdown(value: string): string {
  let openFence: string | null = null
  for (const line of value.split("\n")) {
    const fence = readMarkdownFence(line)
    if (!fence) continue
    if (!openFence) {
      openFence = fence[1]
    } else if (fence[1][0] === openFence[0]
      && fence[1].length >= openFence.length
      && !fence[2].trim()) {
      openFence = null
    }
  }
  return openFence ? `${value}${value.endsWith("\n") ? "" : "\n"}${openFence}` : value
}

// Preserve each line's Markdown syntax, including indentation, fenced code and
// the two trailing spaces that mean a hard line break. Drop only outer blanks.
function normalizeAssistantMarkdownLines(body: string): string {
  const lines = body.split(/\r?\n/)
  let first = 0
  let last = lines.length
  while (first < last && lines[first]?.trim() === "") first += 1
  while (last > first && lines[last - 1]?.trim() === "") last -= 1
  return lines.slice(first, last).join("\n")
}

function looksLikeStructuredYamlDocument(value: string): boolean {
  // YAML-shaped prose can overlap a valid YAML sequence, but inline Markdown
  // formatting is an unambiguous signal that this is meant for the Markdown
  // renderer rather than a byte-faithful serialized-document surface.
  // A link or image counts from its `](`: while an answer streams, the target
  // is still being written ("![Grafic](https://upload.example.org/gra").
  if (/(?:`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\[[^[\]\n]+\]\()/u.test(value)) {
    return false
  }

  const lines = value.split(/\r?\n/).filter((line) => line.trim().length > 0)
  if (lines.length < 2) return false

  // A root mapping and a root sequence side by side is not one YAML document
  // (YAML rejects it), but it is the commonest answer shape there is:
  // "Stare: gata" and then "- Teste trecute" (lane C, 13 Oct 2026).
  if (lines.some((line) => /^-\s+\S/u.test(line)) && lines.some((line) => /^[^\s#-]/u.test(line) && isYamlMappingLine(line))) {
    return false
  }

  // A root sequence of plain strings is also an ordinary Markdown bullet
  // answer. Without a mapping or document marker there is no evidence that
  // it was intended as a serialized document.
  if (!lines.some((line) => /^(?:---|\.\.\.)$/.test(line.trim())
    || (/^[^\s#-]/u.test(line) && isYamlMappingLine(line)))) return false

  // A Markdown heading followed by ordinary top-level bullets is valid-looking
  // YAML only to a permissive parser. It is the common assistant prose shape,
  // while a serialized mapping's sequence value is indented below its key.
  if (lines.some((line, index) => (
    /^[^:\r\n]+:\s*$/u.test(line.trim())
    && /^-\s+\S/u.test(lines[index + 1] || "")
  ))) return false

  let structuralLines = 0
  for (const line of lines) {
    const trimmed = line.trim()
    if (/^(?:---|\.\.\.)$/.test(trimmed) || trimmed.startsWith("#")) continue
    if (/^-\s+\S/u.test(trimmed) || isYamlMappingLine(trimmed)) {
      structuralLines += 1
      continue
    }
    if (/^\s+\S/u.test(line)) continue
    return false
  }
  return structuralLines >= 2
}

/**
 * `key: value` as YAML spells it: the first colon is followed by a space or
 * ends the line. Owner, 11 Oct 2026: Romanian prose with a time in every
 * paragraph ("oprit la 10:02", "până la 10:08") counted as a mapping, so a
 * streaming answer sat in an unwrapped monospace box until a paragraph
 * without a colon arrived. A key is also short and is not a sentence.
 */
function isYamlMappingLine(line: string): boolean {
  const match = /^([^:\r\n]+):(?:\s|$)/u.exec(line.trim())
  if (!match) return false
  const key = match[1]!.trim()
  return key.length > 0 && key.length <= 64 && !/[.,;!?]\s/u.test(key)
}

export function repairCommonUtf8Mojibake(value: string): string {
  return [
    ["\u00C3\u00A2", "\u00E2"],
    ["\u00C3\u0082", "\u00C2"],
    ["\u00C3\u00AE", "\u00EE"],
    ["\u00C3\u008E", "\u00CE"],
    ["\u00C4\u0083", "\u0103"],
    ["\u00C4\u0082", "\u0102"],
    ["\u00C4\u0192", "\u0103"],
    ["\u00C4\u201A", "\u0102"],
    ["\u00C8\u0099", "\u0219"],
    ["\u00C8\u0098", "\u0218"],
    ["\u00C8\u009B", "\u021B"],
    ["\u00C8\u009A", "\u021A"],
    ["\u00C8\u2122", "\u0219"],
    ["\u00C8\u02DC", "\u0218"],
    ["\u00C8\u203A", "\u021B"],
    ["\u00C8\u0161", "\u021A"],
    ["\u00E2\u20AC\u017E", "\u201E"],
    ["\u00E2\u20AC\u009D", "\u201D"],
    ["\u00E2\u20AC\u009E", "\u201E"],
    ["\u00E2\u20AC\u2122", "'"],
    ["\u00E2\u20AC\u201C", "-"],
    ["\u00E2\u20AC\u201D", "-"],
    ["\u00C2\u00B7", "\u00B7"],
  ].reduce((text, [broken, fixed]) => text.split(broken).join(fixed), value)
}

function linkifyAssistantMarkdown(value: string, workspaceId: string, conversationId: string | null) {
  const linkStore: string[] = []
  const existingMaskPrefixes = new Set([...value.matchAll(/@@V(\d+)[CL]MASK/g)].map((match) => match[1]))
  let maskId = 0
  while (existingMaskPrefixes.has(String(maskId))) maskId += 1
  const linkPrefix = `V${maskId}L`

  // Original code ranges were protected before any prose transformation.
  let masked = value

  // 2–3. Rewrite workspace links and protect explicit links in one forward
  // scan. An absent closing delimiter must never rescan the remaining body
  // from every opening bracket while a response is streaming.
  const linkStart = /\[([^[\]]+)\]\(/g
  const segments: string[] = []
  let copiedThrough = 0
  let closeParenthesis = masked.indexOf(")")
  for (let match = linkStart.exec(masked); match; match = linkStart.exec(masked)) {
    const targetStart = linkStart.lastIndex
    if (closeParenthesis >= 0 && closeParenthesis < targetStart) closeParenthesis = masked.indexOf(")", targetStart)
    if (closeParenthesis < 0) break
    const full = masked.slice(match.index, closeParenthesis + 1)
    const target = /^<?([^)\s>]+)>?$/.exec(masked.slice(targetStart, closeParenthesis))?.[1]
    const href = target ? resolveWorkspacePathHref(target, workspaceId, conversationId) : null
    segments.push(masked.slice(copiedThrough, match.index), stash(linkStore, linkPrefix, href ? `[${match[1]}](${href})` : full))
    copiedThrough = closeParenthesis + 1
    linkStart.lastIndex = copiedThrough
  }
  segments.push(masked.slice(copiedThrough))
  masked = segments.join("")

  // A one-letter Windows drive is not a CommonMark autolink scheme. Give
  // angle-wrapped file paths an ordinary link; the editor still binds roots.
  masked = masked.replace(/<((?:\/?[a-z]:[\\/]|\\\\)[^<>\r\n]+)>/giu, (_match, target: string) =>
    stash(linkStore, linkPrefix, `[${target.replace(/([\\[\]])/gu, "\\$1")}](${`<${target}>`})`))

  // 4. Bare relative workspace paths in prose -> studio links (with :line label).
  masked = masked.replace(
    RELATIVE_WORKSPACE_PATH,
    (_match, prefix: string, path: string, lineAnchor: string) =>
      `${prefix}[${path}${lineAnchor}](${buildStudioCodeHref(workspaceId, conversationId, path)})`,
  )

  // 5. Bare public URLs -> links.
  masked = masked.replace(
    /(^|[\s(])(https?:\/\/[^\s)]+)/g,
    (_match, prefix: string, url: string) => {
      let destinationEnd = url.length
      while (destinationEnd > 0 && URL_TRAILING_PUNCTUATION.has(url[destinationEnd - 1])) destinationEnd -= 1
      const punctuation = url.slice(destinationEnd)
      const destination = url.slice(0, destinationEnd)
      return `${prefix}[${destination}](${destination})${punctuation}`
    },
  )

  // 6. Restore protected segments (links first, then code).
  masked = restore(masked, linkStore, linkPrefix)
  return masked
}

export function resolveWorkspacePathHref(
  target: string,
  workspaceId: string,
  conversationId: string | null,
): string | null {
  const raw = target.trim()
  if (!raw || /^(https?:|mailto:|tel:|#)/i.test(raw) || raw.startsWith("/")) {
    return null
  }
  const relativeMatch = new RegExp(
    String.raw`^(?:\.{0,2}/)?(?:[\w.-]+/)*[\w.-]+\.(?:${WORKSPACE_PATH_EXTENSIONS})(?![\w-]|\.\w)`,
  ).exec(raw)
  if (relativeMatch) {
    return buildStudioCodeHref(workspaceId, conversationId, relativeMatch[0].replace(/^\.?\//, ""))
  }
  return null
}

function buildStudioCodeHref(workspaceId: string, conversationId: string | null, path: string) {
  // Carries the conversation the link was written in. Without it, route
  // resolution treats the missing id as "pick one for me" and moves the reader
  // out of the thread they were reading.
  return buildCodevalancheStudioFileRoute({ workspaceId, conversationId, path, tab: "code" })
}

// Mask/restore uses an ASCII sentinel that never matches the path, link, or URL
// patterns above and carries no surrounding whitespace, so multi-line code
// blocks restore with their original newlines intact.
function stash(store: string[], prefix: string, value: string): string {
  const token = `@@${prefix}MASK${store.length}@@`
  store.push(value)
  return token
}

function restore(value: string, store: string[], prefix: string): string {
  return value.replace(new RegExp(`@@${prefix}MASK(\\d+)@@`, "g"), (match, index: string) => store[Number(index)] ?? match)
}

type MarkdownCodeRange = { start: number; end: number }

function parseMarkdownCodeRanges(value: string): MarkdownCodeRange[] {
  const ranges: MarkdownCodeRange[] = []
  const pending: Nodes[] = [fromMarkdown(value, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })]
  while (pending.length) {
    const node = pending.pop()!
    if (node.type === "code" || node.type === "inlineCode") {
      const start = node.position?.start.offset
      const end = node.position?.end.offset
      if (start !== undefined && end !== undefined) ranges.push({ start, end })
    } else if ("children" in node) pending.push(...node.children)
  }
  return ranges
}

function readMarkdownCodeRanges(value: string): MarkdownCodeRange[] {
  // Indentation, block quotes and HTML can carry block context across blank
  // lines. Keep the complete GFM parse for those documents and open fences.
  if (/(?:^|\n)(?:[ \t>]|(?:[-+*]|\d{1,9}[.)]) {2})|[<\t]/.test(value)) return parseMarkdownCodeRanges(value)
  const blocks = value.split(/((?:\r?\n){2,})/)
  for (const block of blocks) {
    let open: string | null = null
    for (const line of block.split("\n")) {
      const fence = readMarkdownFence(line)
      if (!fence) continue
      if (!open) open = fence[1]
      else if (fence[1][0] === open[0] && fence[1].length >= open.length && !fence[2].trim()) open = null
    }
    if (open) return parseMarkdownCodeRanges(value)
  }
  // Independent top-level blocks share the installed grammar. Repeated blocks
  // reuse ranges only within this call; no streamed text is retained afterward.
  const parsed = new Map<string, MarkdownCodeRange[]>()
  const ranges: MarkdownCodeRange[] = []
  let offset = 0
  for (const block of blocks) {
    if (/[`~]/.test(block)) {
      let held = parsed.get(block)
      if (!held) { held = parseMarkdownCodeRanges(block); parsed.set(block, held) }
      for (const range of held) ranges.push({ start: range.start + offset, end: range.end + offset })
    }
    offset += block.length
  }
  return ranges
}

function protectMarkdownCode(value: string): { masked: string; restore: (value: string) => string } {
  // No code production can start without a backtick/tilde or a block/container
  // prefix. This syntax absence check avoids parsing code-free plain strings;
  // it is not a size-dependent fallback or a substitute container parser.
  if (!/[`~]|(?:^|\n)[ \t>+*-]|(?:^|\n)\d{1,9}[.)]/.test(value)) return { masked: value, restore: rendered => rendered }
  const existing = new Set([...value.matchAll(/@@V(\d+)[CL]MASK/g)].map(match => match[1]))
  let id = 0
  while (existing.has(String(id))) id += 1
  const prefix = `V${id}C`
  const store: string[] = []
  // This compatibility string API is not used by the chat renderer. Its code
  // spans follow the same installed GFM grammar, while the UI parses once.
  const ranges = readMarkdownCodeRanges(value)
  ranges.sort((left, right) => left.start - right.start)
  const output: string[] = []
  let copiedThrough = 0
  for (const range of ranges) {
    output.push(value.slice(copiedThrough, range.start), stash(store, prefix, value.slice(range.start, range.end)))
    copiedThrough = range.end
  }
  output.push(value.slice(copiedThrough))
  const masked = output.join("")
  return { masked, restore: rendered => restore(rendered, store, prefix) }
}

function readMarkdownFence(line: string, inContainer = false): RegExpExecArray | null {
  const fence = (inContainer ? /^[ \t]*(`{3,}|~{3,})(.*)$/ : /^ {0,3}(`{3,}|~{3,})(.*)$/).exec(line.endsWith("\r") ? line.slice(0, -1) : line)
  return fence && !(fence[1][0] === "`" && fence[2].includes("`")) ? fence : null
}

/**
 * What Copy puts on the clipboard: the words the person said, without the
 * hidden voice instruction of a hands-free turn; an answer without its
 * `<voice>` markers.
 */
export function readChatMessageCopyText(body: string): string {
  return hideCodevalancheAutomationDecisionLine(hideCodevalancheVoiceBlockMarkers(stripCodevalancheVoiceTurnInstruction(body)))
}

/** Copy of a person's own message: only the hidden voice instruction goes, their literal words stay. */
export function readChatPersonCopyText(body: string): string {
  return stripCodevalancheVoiceTurnInstruction(body)
}
