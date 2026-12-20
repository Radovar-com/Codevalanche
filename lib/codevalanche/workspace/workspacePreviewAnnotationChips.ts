import { readPageLink } from "./codevalanchePageLink.ts"
import { CODEVALANCHE_UNTRUSTED_DATA_MARKER, readCodevalancheUntrustedDataEnvelope } from "../../agent/codevalancheUntrustedDataEnvelope.ts"
import { PAGE_COMMENT_UNTRUSTED_SOURCE } from "../../desktop/codevalanchePageCommentTurn.ts"
import type { CodevalanchePreviewAnnotationTweak } from "./workspacePreviewInspectorProtocol.ts"
import {
  CODEVALANCHE_ANNOTATION_PRESENTATION_PROPS,
  formatCodevalanchePreviewAnnotationBox,
  formatCodevalanchePreviewAnnotationTarget,
  formatCodevalanchePreviewAnnotationViewport,
  resolveCodevalancheAnnotationPageScope,
  resolveCodevalanchePreviewAnnotationPageIdentity,
  type CodevalanchePreviewInspectorElementEvidence,
  type CodevalanchePreviewInspectorPinMarker,
  type CodevalanchePreviewInspectorStyle,
} from "./workspacePreviewInspectorProtocol.ts"
import {
  formatCodevalancheVerifiedPreviewSource,
  type CodevalancheVerifiedPreviewSource,
} from "./visual/sourceBinding.ts"

/**
 * Annotation chips: elements the person clicked on a page in annotate mode,
 * waiting in the main chat composer next to what they are typing (owner
 * decision 2026-09-25: "annotate works like Claude").
 *
 * A click adds a chip; the person can click more elements, remove a chip and
 * write their own message; Send submits ONE turn with the message and every
 * chip. The agent receives each element's full technical context; the
 * transcript shows the chips compactly. Nothing about a chip outlives the turn
 * it was sent in: there is no ledger, no lifecycle and no persisted pin.
 *
 * RETIRED HERE: the numbered pin ledger (`workspacePreviewAnnotationPins.ts`)
 * with its open / sent / handled / verified lifecycle, the Browser panel's own
 * mini composer and the persistent "Pins" panel pinned above the page.
 *
 * Everything here is pure, so the prompt, the display form and the numbering
 * are tested in node; the React state and the overlay consume this contract.
 */

/** The most elements one message carries; each may bring a picture. */
export const CODEVALANCHE_PREVIEW_ANNOTATION_CHIP_LIMIT = 8

export type CodevalanchePreviewAnnotationChip = {
  id: string
  /** What the person reads: `h1 "A little less on your mind."`. */
  label: string
  /** The element as the overlay reported it, never with an image. */
  evidence: CodevalanchePreviewInspectorElementEvidence
  /** The page the element was picked on; markers are drawn only there. */
  previewKey: string | null
  /** The page's address when it is known (the preview's or the tab's). */
  pageUrl: string | null
  /** A source file known to exist in the workspace, or null. Never guessed. */
  source: CodevalancheVerifiedPreviewSource | null
  /** Annotation wave 1: what the person wrote beside the element on the page, or null. */
  note?: string | null
  /** Annotation wave 2: what the quick tweaks changed on the page, "from" and "to". */
  tweaks?: readonly CodevalanchePreviewAnnotationTweak[] | null
  createdAt: string
}

export type CodevalanchePreviewAnnotationChipAddResult<TChip> =
  | { added: true; chips: TChip[] }
  | { added: false; reason: "duplicate" | "full"; chips: readonly TChip[] }

const MAX_FIELD_LENGTH = 4_000
const MAX_MESSAGE_LENGTH = 100_000

export function buildCodevalanchePreviewAnnotationChip(input: {
  id: string
  evidence: CodevalanchePreviewInspectorElementEvidence
  previewKey: string | null
  pageUrl: string | null
  createdAt: string
}): CodevalanchePreviewAnnotationChip {
  const { screenshotDataUrl: _screenshot, ...evidence } = input.evidence
  return {
    id: input.id,
    label: formatCodevalanchePreviewAnnotationTarget(evidence).label,
    evidence,
    previewKey: input.previewKey,
    pageUrl: sanitizeField(input.pageUrl) || null,
    source: null,
    createdAt: input.createdAt,
  }
}

/**
 * The address of the page an element was picked on: the route the page itself
 * reported, on the origin the host knows it by. A route that does not resolve
 * leaves the host's address as it is.
 */
export function resolveCodevalanchePreviewAnnotationPageUrl(
  baseUrl: string | null | undefined,
  pageRoute: string | null | undefined,
): string | null {
  const base = baseUrl?.trim()
  if (!base) return null
  try {
    const host = new URL(base)
    if (host.protocol !== "http:" && host.protocol !== "https:") return null
    const url = new URL(pageRoute?.trim() || "/", host)
    return url.origin === host.origin ? url.href : host.href
  } catch {
    return null
  }
}

/**
 * Same page, same route, same element: clicking it twice adds it once. Two
 * different boxes drawn on one element are two places on it, so two chips.
 */
export function isSameCodevalanchePreviewAnnotationChipTarget(
  left: Pick<CodevalanchePreviewAnnotationChip, "evidence" | "previewKey">,
  right: Pick<CodevalanchePreviewAnnotationChip, "evidence" | "previewKey">,
) {
  return resolveCodevalanchePreviewAnnotationPageIdentity(left.previewKey) ===
      resolveCodevalanchePreviewAnnotationPageIdentity(right.previewKey) &&
    stripHash(left.evidence.pageRoute) === stripHash(right.evidence.pageRoute) &&
    left.evidence.selector === right.evidence.selector &&
    formatBoxKey(left.evidence) === formatBoxKey(right.evidence)
}

/** Only identity is element-relative; evidence/prompt keep their viewport coordinates. */
function formatBoxKey(evidence: Pick<CodevalanchePreviewInspectorElementEvidence, "box" | "rect">) {
  const { box, rect } = evidence
  return box ? formatCodevalanchePreviewAnnotationBox({ rect: {
    ...box,
    left: box.left - rect.left,
    top: box.top - rect.top,
  } }) : ""
}
export function addCodevalanchePreviewAnnotationChip<TChip extends CodevalanchePreviewAnnotationChip>(
  chips: readonly TChip[],
  chip: TChip,
): CodevalanchePreviewAnnotationChipAddResult<TChip> {
  if (chips.some((existing) => existing.id === chip.id || isSameCodevalanchePreviewAnnotationChipTarget(existing, chip))) {
    return { added: false, reason: "duplicate", chips }
  }
  if (chips.length >= CODEVALANCHE_PREVIEW_ANNOTATION_CHIP_LIMIT) {
    return { added: false, reason: "full", chips }
  }
  return { added: true, chips: [...chips, chip] }
}

/**
 * What the overlay draws on one page: a number on each element that is still a
 * chip in the composer. The number is the chip's place in the composer, so the
 * page, the composer and the message agree; a chip removed or sent takes its
 * marker with it.
 */
export function buildCodevalanchePreviewAnnotationChipMarkers(
  chips: readonly (Pick<CodevalanchePreviewAnnotationChip, "id" | "evidence" | "previewKey"> & { state?: "working" | "done" | null })[],
  previewKey: string | null,
): CodevalanchePreviewInspectorPinMarker[] {
  const page = resolveCodevalanchePreviewAnnotationPageIdentity(previewKey)
  if (!page) return []
  const markers: CodevalanchePreviewInspectorPinMarker[] = []
  chips.forEach((chip, index) => {
    if (resolveCodevalanchePreviewAnnotationPageIdentity(chip.previewKey) !== page) return
    markers.push({
      id: chip.id,
      number: index + 1,
      selector: chip.evidence.selector,
      route: chip.evidence.pageRoute || null,
      // The pick itself, so the number sits on that element (at its box) even
      // after the page renders something where its selector pointed.
      ...(chip.evidence.pickId ? { pickId: chip.evidence.pickId } : {}),
      ...(chip.state ? { state: chip.state } : {}),
    })
  })
  return markers
}

/** The file name a chip's picture travels under, so the transcript can pair it with its chip. */
export function buildCodevalanchePreviewAnnotationChipImageName(number: number, mimeType: string) {
  const extension = /jpe?g/i.test(mimeType) ? "jpg" : /webp/i.test(mimeType) ? "webp" : "png"
  return `annotation-${number}.${extension}`
}

/** Reads the chip number back from a picture's file name; null for any other file. */
export function readCodevalanchePreviewAnnotationChipImageNumber(fileName: string | null | undefined) {
  const match = /^annotation-(\d{1,2})\.(?:png|jpg|webp)$/i.exec(fileName?.trim() || "")
  return match ? Number(match[1]) : null
}

// ---------------------------------------------------------------------------
// What the person sees: their message, then one short line per chip. The
// transcript reads it back into chips. A chip turn is stored as its full prompt
// (see `readCodevalanchePreviewAnnotationTurnPromptDisplay`), which the
// transcript turns into this form before it renders it.
// ---------------------------------------------------------------------------

const CHIP_DISPLAY_LINE = /^\[(\d{1,2})\] ([a-z][a-z0-9._-]*(?: "[^\n]*")?)$/

export type CodevalanchePreviewAnnotationTurnDisplay = {
  message: string
  chips: Array<{ number: number; label: string }>
}

export function buildCodevalanchePreviewAnnotationTurnDisplay(input: {
  message: string
  chips: readonly Pick<CodevalanchePreviewAnnotationChip, "label">[]
}) {
  const message = input.message.trim()
  const lines = input.chips.map((chip, index) => `[${index + 1}] ${sanitizeField(chip.label)}`)
  return [message, lines.join("\n")].filter(Boolean).join("\n\n")
}

/**
 * The chips at the end of a display body: consecutive `[n] label` lines,
 * numbered from 1, after a blank line (or the whole body). Anything else is an
 * ordinary message and reads back as null.
 */
export function parseCodevalanchePreviewAnnotationTurnDisplay(
  body: string | null | undefined,
): CodevalanchePreviewAnnotationTurnDisplay | null {
  const lines = (body || "").replace(/\r\n?/g, "\n").replace(/\s+$/u, "").split("\n")
  let start = lines.length
  while (start > 0 && CHIP_DISPLAY_LINE.test(lines[start - 1] ?? "")) start -= 1
  if (start === lines.length) return null
  if (start > 0 && (lines[start - 1] ?? "").trim() !== "") return null
  const chips: CodevalanchePreviewAnnotationTurnDisplay["chips"] = []
  for (const line of lines.slice(start)) {
    const match = CHIP_DISPLAY_LINE.exec(line)
    if (!match) return null
    chips.push({ number: Number(match[1]), label: match[2] })
  }
  if (chips.some((chip, index) => chip.number !== index + 1)) return null
  return { message: lines.slice(0, start).join("\n").trim(), chips }
}

// ---------------------------------------------------------------------------
// What the agent receives (#160, owner law "100% natural", 12 Oct 2026): the
// message as written, then each element as DATA, the way the person would
// paste it themselves: `[n] tag "text"`, then `- key: value` lines (url,
// route, selector, rect, viewport, style, source, image). No sentence of
// Codevalanche's: nothing says what the person did, whose page it is, or what
// the model should do with it — the model reads the person's words and decides
// natively. The keys are DOM/CSS names, the same bytes in every interface
// language: the interface language is not the conversation language, and a
// label in it would pull the model towards it as English prose pulled it
// towards English (`codevalanche-localization-prompt-boundary.test.mts`).
//
// RETIRED HERE: "The person marked this element on the page for this
// message:", "Visual context: N attached images (...), each a crop of the
// page with the marked element outlined.", "This element is on this project's
// own pages. When the message asks for a change, make it in the project's
// source files; do not only describe it. ..." and "... on a web page outside
// this project. Follow the message; ...". Turns stored in that shape still
// read back as chips (`readLegacyAnnotationTurnPromptDisplay`).
// ---------------------------------------------------------------------------

const DATA_LINE = /^- [a-z][a-z-]{0,23}:(?: .*)?$/
/** Every element of a turn carries its rect: the fingerprint of an element block. */
const RECT_LINE = /^- rect: x=-?\d+, y=-?\d+, width=\d+, height=\d+$/
/** A comment on a published page carries its page address instead (`codevalanchePageCommentTurn.ts`). */
const PAGE_LINE = /^- page: codevalanche:\/\/page\/[0-9a-f-]{36}(?:\?v=[1-9]\d{0,9})?$/

/**
 * The display form of a turn stored as the prompt the agent received.
 *
 * A native harness (Codex, Claude Code, ...) is given a turn's display text
 * as the turn itself, and the transcript records that same text; so a chip
 * turn travels, and is stored, as the full prompt below, and this is what
 * the transcript reads it back as: the person's words, then one `[n] label`
 * line per element (`buildCodevalanchePreviewAnnotationTurnDisplay`).
 *
 * Answers null for anything that is not exactly that shape: after the words
 * and a blank line, numbered elements from 1 to the end of the prompt, each a
 * `[n] label` line followed by its data lines, one of them its `rect`.
 */
export function readCodevalanchePreviewAnnotationTurnPromptDisplay(prompt: string | null | undefined): string | null {
  const lines = withoutPageEnvelope((prompt || "").replace(/\r\n?/g, "\n").replace(/\s+$/u, "").split("\n"))
  const legacy = readLegacyAnnotationTurnPromptDisplay(lines)
  if (legacy !== undefined) return legacy
  for (let start = lines.length - 1; start >= 0; start -= 1) {
    if (CHIP_DISPLAY_LINE.exec(lines[start] ?? "")?.[1] !== "1") continue
    if (start > 0 && (lines[start - 1] ?? "").trim() !== "") continue
    const chips = readElementBlocks(lines.slice(start))
    if (chips) return buildCodevalanchePreviewAnnotationTurnDisplay({ message: lines.slice(0, start).join("\n"), chips })
  }
  return null
}

function readElementBlocks(lines: readonly string[]): Array<{ label: string }> | null {
  const chips: Array<{ label: string }> = []
  let index = 0
  while (index < lines.length) {
    const chip = CHIP_DISPLAY_LINE.exec(lines[index] ?? "")
    if (!chip || Number(chip[1]) !== chips.length + 1) return null
    index += 1
    let hasRect = false
    while (index < lines.length && DATA_LINE.test(lines[index] ?? "")) {
      if (RECT_LINE.test(lines[index] ?? "") || PAGE_LINE.test(lines[index] ?? "")) hasRect = true
      index += 1
    }
    if (!hasRect) return null
    chips.push({ label: chip[2] })
    if (index === lines.length) break
    // Elements are separated by exactly one blank line; anything else ends the shape.
    if ((lines[index] ?? "") !== "" || index + 1 === lines.length) return null
    index += 1
  }
  return chips.length > 0 ? chips : null
}

/**
 * A page-comment turn ends with what the page wrote, in one untrusted-data envelope. The person never sees
 * it: the transcript reads the turn without it, and only an envelope with the page-comment source counts.
 */
function withoutPageEnvelope(lines: string[]): string[] {
  const opening = lines.findLastIndex(line => line.startsWith(`<<<${CODEVALANCHE_UNTRUSTED_DATA_MARKER} id=`))
  if (opening < 2 || lines[opening - 1] !== "") return lines
  const envelope = readCodevalancheUntrustedDataEnvelope(lines.slice(opening).join("\n"))
  return envelope?.source === PAGE_COMMENT_UNTRUSTED_SOURCE ? lines.slice(0, opening - 1) : lines
}

const LEGACY_MARKED_ELEMENTS_LINE =
  /^The person marked (?:this element|these (\d{1,2}) elements) on the page for this message(?:, numbered as they appear on their screen)?:$/

/**
 * Turns sent before #160 opened their elements with an English sentence and
 * closed with instructions. They are in people's transcripts, so they keep
 * reading back as chips. `undefined`: not that shape; `null`: that line, but
 * not a chip turn.
 */
function readLegacyAnnotationTurnPromptDisplay(lines: readonly string[]): string | null | undefined {
  const introAt = lines.findIndex((line) => LEGACY_MARKED_ELEMENTS_LINE.test(line))
  if (introAt < 0) return undefined
  const announced = LEGACY_MARKED_ELEMENTS_LINE.exec(lines[introAt] ?? "")?.[1]
  const expected = announced ? Number(announced) : 1
  const chips: Array<{ label: string }> = []
  for (let index = introAt + 1; index < lines.length; index += 1) {
    const chip = CHIP_DISPLAY_LINE.exec(lines[index] ?? "")
    if (!chip) continue
    if (Number(chip[1]) !== chips.length + 1 || !/^- (?:Page|Route): /u.test(lines[index + 1] ?? "")) return null
    chips.push({ label: chip[2] })
  }
  if (chips.length === 0 || chips.length !== expected) return null
  return buildCodevalanchePreviewAnnotationTurnDisplay({ message: lines.slice(0, introAt).join("\n"), chips })
}

// Published pages have an immutable version and a structural path. Keep the evidence
// on the chip for the inspector. On the wire only the label needs a short text excerpt.
function pointBlock(chip: CodevalanchePreviewAnnotationChip, number: number) {
  const page = readPageLink(chip.pageUrl)
  if (!page?.version || chip.previewKey !== "codevalanche-page:" + page.pageId || chip.source || chip.evidence.box) return null
  const { selector, id } = chip.evidence
  if (!/^body(?: > [a-z][a-z0-9-]*:nth-of-type\([1-9]\d*\)){0,12}$/u.test(selector)) return null
  const deep = selector.length > 95
  const raw = sanitizeField(chip.label)
  const encoder = new TextEncoder()
  const limit = deep ? 32 : 46
  let label = raw
  if (encoder.encode(raw).length > limit && raw.endsWith('"')) {
    const bytes = new Uint8Array(limit)
    const { read } = encoder.encodeInto(raw, bytes)
    label = raw.slice(0, read) + '…"'
  }
  const lines = ["[" + number + "] " + label]
  if (deep) {
    // All tag names and sibling indices, in order. Never truncate the locator.
    const path = selector.replace(/ > ([a-z][a-z0-9-]*):nth-of-type\((\d+)\)/gu, "/$1:$2")
    lines.push("- page: " + chip.pageUrl, "- nth-of-type: " + path)
  } else {
    lines.push("- url: " + chip.pageUrl, "- selector: " + selector, "- rect: " + formatCodevalanchePreviewAnnotationBox(chip.evidence))
  }
  if (id && /^[a-zA-Z0-9_.:-]{1,24}$/u.test(id)) lines.push("- anchor: " + id)
  return lines.join("\n")
}

/**
 * The message of a turn (annotation wave 1): the composer's words, then each
 * note written on the page as a numbered line, the number being its chip's
 * (`2. Make it bigger`). Elements that share one note (Shift+click) share its
 * line (`1, 2. Same width`). The words are the person's own, so the transcript
 * shows them as written and the agent reads them as the request; nothing of
 * Codevalanche's is added.
 */
export function buildCodevalanchePreviewAnnotationTurnMessage(
  message: string,
  chips: readonly Pick<CodevalanchePreviewAnnotationChip, "note">[],
) {
  const lines: string[] = []
  let index = 0
  while (index < chips.length) {
    const note = (chips[index].note || "").trim()
    if (!note) {
      index += 1
      continue
    }
    const numbers = [index + 1]
    while (index + numbers.length < chips.length && (chips[index + numbers.length].note || "").trim() === note) {
      numbers.push(index + numbers.length + 1)
    }
    const [first, ...rest] = note.slice(0, MAX_FIELD_LENGTH).split("\n")
    lines.push([`${numbers.join(", ")}. ${first}`, ...rest.map((line) => `   ${line}`)].join("\n"))
    index += numbers.length
  }
  return [message.trim(), lines.join("\n")].filter(Boolean).join("\n\n")
}

export function buildCodevalanchePreviewAnnotationTurnPrompt(input: {
  message: string
  chips: readonly CodevalanchePreviewAnnotationChip[]
  /** Numbers of the chips whose picture travels with the turn (`annotation-<n>`). */
  attachedImageNumbers?: readonly number[]
}) {
  const message = input.message.trim().slice(0, MAX_MESSAGE_LENGTH)
  const imageNumbers = new Set((input.attachedImageNumbers || []).filter((number) => Number.isInteger(number)))
  const blocks = input.chips.map((chip, index) => {
    const number = index + 1
    const point = !imageNumbers.has(number) && pointBlock(chip, number)
    if (point) return point
    const evidence = chip.evidence
    const lines = [`[${number}] ${sanitizeField(chip.label)}`]
    if (chip.pageUrl) lines.push(`- url: ${sanitizeField(chip.pageUrl)}`)
    lines.push(`- route: ${sanitizeField(evidence.pageRoute) || "/"}`)
    lines.push(`- selector: ${sanitizeField(evidence.selector)}`)
    lines.push(`- rect: ${formatCodevalanchePreviewAnnotationBox(evidence)}`)
    // The box the person drew on the element, in the same pixels as its rect.
    if (evidence.box) lines.push(`- box: ${formatCodevalanchePreviewAnnotationBox({ rect: evidence.box })}`)
    lines.push(`- viewport: ${formatCodevalanchePreviewAnnotationViewport(evidence)}`)
    // 1.1.36, bug 12: what the element is, as the composer's popover shows it.
    lines.push(`- element: <${sanitizeField(evidence.tagName).toLowerCase() || "element"}>`)
    if (evidence.component) lines.push(`- component: ${sanitizeField(evidence.component)}`)
    // Annotation wave 1: the components it sits in (nearest first) and the nearest one's simple props.
    const stack = formatComponentStack(evidence.componentStack)
    if (stack) lines.push(`- components: ${stack}`)
    const localPage = Boolean(chip.pageUrl) && resolveCodevalancheAnnotationPageScope(chip.pageUrl) === "workspace"
    const props = localPage && Array.isArray(evidence.props) ? formatElementAttributes(evidence.props
      .filter((prop) => CODEVALANCHE_ANNOTATION_PRESENTATION_PROPS.includes(prop?.name) && typeof prop.value === "string")
      .slice(0, 6)) : null
    if (props) lines.push(`- props: ${props}`)
    if (evidence.text) lines.push(`- text: ${sanitizeField(evidence.text)}`)
    if (evidence.quote) lines.push(`- quote: ${sanitizeField(evidence.quote)}`)
    // Annotation wave 2: a little of what is around it, only when there is something to say.
    if (evidence.parent) lines.push(`- parent: ${sanitizeField(evidence.parent)}`)
    const pageErrors = localPage && formatContextList(evidence.pageErrors)
    if (pageErrors) lines.push(`- page-errors: ${pageErrors}`)
    const failedRequests = localPage && formatContextList(evidence.failedRequests)
    if (failedRequests) lines.push(`- failed-requests: ${failedRequests}`)
    // Annotation wave 2: the person already tried it on the page; the source should do the same.
    for (const tweak of chip.tweaks ?? []) {
      const quoted = (value: string) => tweak.property === "text" ? JSON.stringify(sanitizeField(value)) : sanitizeField(value)
      lines.push(`- change: ${tweak.property}: ${quoted(tweak.from)} -> ${quoted(tweak.to)}`)
    }
    const attributes = formatElementAttributes(evidence.attributes)
    if (attributes) lines.push(`- attributes: ${attributes}`)
    const styles = formatElementStyles(evidence.style)
    if (styles) lines.push(`- style: ${styles}`)
    // A source file is named only when it is known to exist in the workspace
    // (the element's own binding, the preview's entry file, or a route file
    // the workspace has). A page outside the project never has one.
    const external = resolveCodevalancheAnnotationPageScope(chip.pageUrl) === "external"
    if (!external && chip.source) lines.push(`- source: ${formatCodevalancheVerifiedPreviewSource(chip.source)}`)
    if (imageNumbers.has(number)) lines.push(`- image: annotation-${number}`)
    return lines.join("\n")
  })
  return [message, ...blocks].filter(Boolean).join("\n\n")
}

function formatComponentStack(stack: readonly string[] | null | undefined) {
  const names = (stack || []).map((name) => sanitizeField(name)).filter(Boolean).slice(0, 5)
  return names.length > 1 ? names.join(" < ") : null
}

function formatElementStyles(style: CodevalanchePreviewInspectorStyle | undefined) {
  if (!style) return null
  const parts: string[] = []
  if (style.color) parts.push(`color ${sanitizeField(style.color)}`)
  if (style.backgroundColor) parts.push(`background ${sanitizeField(style.backgroundColor)}`)
  const font = [style.fontSize, style.lineHeight ? `/${style.lineHeight}` : null, style.fontFamily, style.fontWeight]
    .filter((part): part is string => Boolean(part))
  if (font.length > 0) parts.push(`font ${sanitizeField(font.join(" ").replace(" /", "/"))}`)
  if (style.padding) parts.push(`padding ${sanitizeField(style.padding)}`)
  if (style.margin) parts.push(`margin ${sanitizeField(style.margin)}`)
  if (style.border) parts.push(`border ${sanitizeField(style.border)}`)
  if (style.borderRadius) parts.push(`radius ${sanitizeField(style.borderRadius)}`)
  if (style.display) parts.push(`display ${sanitizeField(style.display)}`)
  if (style.gap) parts.push(`gap ${sanitizeField(style.gap)}`)
  if (style.textAlign) parts.push(`text-align ${sanitizeField(style.textAlign)}`)
  if (style.position) parts.push(`position ${sanitizeField(style.position)}`)
  if (style.flexDirection) parts.push(`flex-direction ${sanitizeField(style.flexDirection)}`)
  if (style.justifyContent) parts.push(`justify-content ${sanitizeField(style.justifyContent)}`)
  if (style.alignItems) parts.push(`align-items ${sanitizeField(style.alignItems)}`)
  if (style.width) parts.push(`width ${sanitizeField(style.width)}`)
  if (style.height) parts.push(`height ${sanitizeField(style.height)}`)
  return parts.length > 0 ? parts.join("; ") : null
}

/** A few short items on one line, " | " between them. */
function formatContextList(items: readonly string[] | null | undefined) {
  if (!Array.isArray(items)) return ""
  return items.filter((item): item is string => typeof item === "string").map((item) => sanitizeField(item).slice(0, 160)).filter(Boolean).slice(0, 3).join(" | ")
}

/** `name="value"` pairs, the way markup writes them; a quote inside a value is escaped. */
function formatElementAttributes(attributes: CodevalanchePreviewInspectorElementEvidence["attributes"]) {
  const parts = (attributes || [])
    .filter((attribute) => attribute && typeof attribute.name === "string" && sanitizeField(attribute.name))
    .map((attribute) => `${sanitizeField(attribute.name)}="${sanitizeField(attribute.value).replaceAll('"', '\\"')}"`)
  return parts.length > 0 ? sanitizeField(parts.join(" ")) : null
}

function stripHash(route: string | null | undefined) {
  const value = route || "/"
  const hash = value.indexOf("#")
  return hash === -1 ? value : value.slice(0, hash)
}

function sanitizeField(value: string | null | undefined) {
  return Array.from(value || "", (character) => {
    const codePoint = character.codePointAt(0) ?? 0
    return codePoint <= 31 || (codePoint >= 127 && codePoint <= 159) || codePoint === 0x2028 || codePoint === 0x2029
      ? " "
      : character
  }).join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_FIELD_LENGTH)
}
