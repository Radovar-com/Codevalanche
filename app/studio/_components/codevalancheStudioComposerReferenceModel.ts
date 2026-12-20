import { translateCodevalancheStudio as studioT, type CodevalancheStudioLocaleKey } from "../../../lib/localization/codevalancheStudioLocalization.ts"

/**
 * One reference model for everything the composer can point at.
 *
 * Before this model each kind of "thing the prompt refers to" had its own
 * private shape: attachments were `StudioChatPendingAttachment`, files were
 * bare strings pasted into the body, and there was no spelling at all for a
 * thread or for a quoted stretch of an assistant message (`grep 'thread://'`
 * over app/ and lib/ returned nothing on 2026-08-07).
 *
 * The union below is the single vocabulary. Every member has exactly one
 * canonical string spelling, and `parseStudioComposerReference` round-trips it:
 * `parse(format(reference))` is deep-equal to `reference` for every member.
 *
 * FAIL-CLOSED LAW. A spelling this parser cannot read is REFUSED. It is never
 * dropped (the user would silently lose the context they attached) and never
 * forwarded as literal text (the provider would see `thread://abc` as prose and
 * hallucinate around it). `resolveStudioComposerReferences` refuses the WHOLE
 * set if any single member is unreadable, so a half-resolved prompt cannot
 * reach a provider.
 *
 * The projection at the bottom is the path for providers WITHOUT native
 * mention support: references become explicit paths and quoted text inside the
 * prompt body, in the same idiom as
 * `codevalancheDesktopAttachmentPromptContext.ts`.
 */

type StudioComposerFileReference = {
  kind: "file"
  /** POSIX-spelled path. Backslashes are normalized on parse. */
  path: string
  /** Optional 1-based inclusive line span. */
  lines: { start: number; end: number } | null
}

type StudioComposerThreadReference = {
  kind: "thread"
  threadId: string
}

export type StudioComposerQuoteReference = {
  kind: "quote"
  messageId: string
  /** Character range over the source message body that `text` was cut from. */
  range: { start: number; end: number }
  /** Bounded copy of the selected text. Invariant: source.slice(range) === text. */
  text: string
  /** True when the user selected more than the bound allowed. */
  truncated: boolean
}

export type StudioComposerAttachmentReference = {
  kind: "attachment"
  attachmentId: string
  fileName: string
}

export type StudioComposerReference =
  | StudioComposerFileReference
  | StudioComposerThreadReference
  | StudioComposerQuoteReference
  | StudioComposerAttachmentReference

type StudioComposerReferenceRefusalReason =
  | "empty-spelling"
  | "unknown-scheme"
  | "missing-identity"
  | "malformed-range"
  | "malformed-lines"
  | "control-characters"
  | "path-traversal"
  | "malformed-query"

export type StudioComposerReferenceRefusal = {
  spelling: string
  reason: StudioComposerReferenceRefusalReason
}

export type StudioComposerReferenceParse =
  | { ok: true; reference: StudioComposerReference }
  | { ok: false; refusal: StudioComposerReferenceRefusal }

export type StudioComposerReferenceResolution =
  | { ok: true; references: StudioComposerReference[] }
  | { ok: false; refusals: StudioComposerReferenceRefusal[] }

/**
 * Written as escapes, never as literal control bytes in the source. A literal
 * control character inside a character class has silently reached disk in this
 * repo twice and weakened the validator it was supposed to strengthen.
 *
 * The rule is suppressed, not satisfied: matching control characters IS the purpose
 * of this class -- it is the "control-characters" refusal. Narrowing the range to
 * silence eslint would widen what the composer accepts, which is precisely the
 * regression recorded above. Suppress; never shrink the range.
 */
// eslint-disable-next-line no-control-regex -- targeting control chars on purpose
const CONTROL_CHARACTERS = new RegExp("[\u0000-\u001F\u007F]")

/**
 * The quote text is allowed to carry newlines; nothing else control-shaped is.
 * The gap in the middle of the range is the deliberate newline exemption, not an
 * oversight -- closing it to appease eslint would start refusing valid quotes.
 */
// eslint-disable-next-line no-control-regex -- targeting control chars on purpose
const CONTROL_CHARACTERS_EXCEPT_NEWLINE = new RegExp("[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F]")

export const STUDIO_COMPOSER_REFERENCE_TRUNCATION_MARKER = "..."

// ---------------------------------------------------------------- formatting

export function formatStudioComposerReference(reference: StudioComposerReference): string {
  switch (reference.kind) {
    case "file": {
      const path = encodePath(reference.path)
      if (!reference.lines) return `file://${path}`
      return `file://${path}?lines=${reference.lines.start}-${reference.lines.end}`
    }
    case "thread":
      return `thread://${encodeURIComponent(reference.threadId)}`
    case "quote": {
      const query = [
        `range=${reference.range.start}-${reference.range.end}`,
        `text=${encodeURIComponent(reference.text)}`,
      ]
      if (reference.truncated) query.push("truncated=1")
      return `quote://${encodeURIComponent(reference.messageId)}?${query.join("&")}`
    }
    case "attachment":
      return `attachment://${encodeURIComponent(reference.attachmentId)}?name=${encodeURIComponent(reference.fileName)}`
  }
}

// ------------------------------------------------------------------ parsing

export function parseStudioComposerReference(spelling: string): StudioComposerReferenceParse {
  const raw = typeof spelling === "string" ? spelling.trim() : ""
  if (raw.length === 0) return refuse(spelling, "empty-spelling")
  if (CONTROL_CHARACTERS.test(raw)) return refuse(spelling, "control-characters")

  const schemeEnd = raw.indexOf("://")
  if (schemeEnd <= 0) return refuse(spelling, "unknown-scheme")
  const scheme = raw.slice(0, schemeEnd).toLowerCase()
  const rest = raw.slice(schemeEnd + 3)

  const queryStart = rest.indexOf("?")
  const identityPart = queryStart === -1 ? rest : rest.slice(0, queryStart)
  const queryPart = queryStart === -1 ? "" : rest.slice(queryStart + 1)

  const query = parseQuery(queryPart)
  if (!query) return refuse(spelling, "malformed-query")

  switch (scheme) {
    case "file":
      return parseFileReference(spelling, identityPart, query)
    case "thread":
      return parseThreadReference(spelling, identityPart)
    case "quote":
      return parseQuoteReference(spelling, identityPart, query)
    case "attachment":
      return parseAttachmentReference(spelling, identityPart, query)
    default:
      return refuse(spelling, "unknown-scheme")
  }
}

function parseFileReference(
  spelling: string,
  identity: string,
  query: Map<string, string>,
): StudioComposerReferenceParse {
  const decoded = decodePath(identity)
  if (decoded === null) return refuse(spelling, "malformed-query")
  const path = decoded.replace(/\\/g, "/").replace(/\/{2,}/g, "/")
  if (path.length === 0) return refuse(spelling, "missing-identity")
  if (CONTROL_CHARACTERS.test(path)) return refuse(spelling, "control-characters")
  if (path.split("/").some((segment) => segment === "..")) return refuse(spelling, "path-traversal")

  const linesSpelling = query.get("lines")
  let lines: StudioComposerFileReference["lines"] = null
  if (linesSpelling !== undefined) {
    const parsed = parseSpan(linesSpelling)
    if (!parsed || parsed.start < 1) return refuse(spelling, "malformed-lines")
    lines = parsed
  }
  return { ok: true, reference: { kind: "file", path, lines } }
}

function parseThreadReference(spelling: string, identity: string): StudioComposerReferenceParse {
  const threadId = decodeComponent(identity)
  if (threadId === null) return refuse(spelling, "malformed-query")
  if (threadId.length === 0) return refuse(spelling, "missing-identity")
  if (CONTROL_CHARACTERS.test(threadId)) return refuse(spelling, "control-characters")
  return { ok: true, reference: { kind: "thread", threadId } }
}

function parseQuoteReference(
  spelling: string,
  identity: string,
  query: Map<string, string>,
): StudioComposerReferenceParse {
  const messageId = decodeComponent(identity)
  if (messageId === null) return refuse(spelling, "malformed-query")
  if (messageId.length === 0) return refuse(spelling, "missing-identity")
  if (CONTROL_CHARACTERS.test(messageId)) return refuse(spelling, "control-characters")

  const rangeSpelling = query.get("range")
  if (rangeSpelling === undefined) return refuse(spelling, "malformed-range")
  const range = parseSpan(rangeSpelling)
  if (!range || range.start < 0 || range.end <= range.start) return refuse(spelling, "malformed-range")

  const textSpelling = query.get("text")
  if (textSpelling === undefined) return refuse(spelling, "missing-identity")
  const text = decodeComponent(textSpelling)
  if (text === null) return refuse(spelling, "malformed-query")
  if (text.length === 0) return refuse(spelling, "missing-identity")
  if (CONTROL_CHARACTERS_EXCEPT_NEWLINE.test(text)) return refuse(spelling, "control-characters")

  const truncatedSpelling = query.get("truncated")
  if (truncatedSpelling !== undefined && truncatedSpelling !== "1") {
    return refuse(spelling, "malformed-query")
  }
  return {
    ok: true,
    reference: {
      kind: "quote",
      messageId,
      range,
      text,
      truncated: truncatedSpelling === "1",
    },
  }
}

function parseAttachmentReference(
  spelling: string,
  identity: string,
  query: Map<string, string>,
): StudioComposerReferenceParse {
  const attachmentId = decodeComponent(identity)
  if (attachmentId === null) return refuse(spelling, "malformed-query")
  if (attachmentId.length === 0) return refuse(spelling, "missing-identity")
  const nameSpelling = query.get("name")
  if (nameSpelling === undefined) return refuse(spelling, "missing-identity")
  const fileName = decodeComponent(nameSpelling)
  if (fileName === null) return refuse(spelling, "malformed-query")
  if (fileName.length === 0) return refuse(spelling, "missing-identity")
  if (CONTROL_CHARACTERS.test(attachmentId) || CONTROL_CHARACTERS.test(fileName)) {
    return refuse(spelling, "control-characters")
  }
  return { ok: true, reference: { kind: "attachment", attachmentId, fileName } }
}

/**
 * The composer's single door. Any unreadable member refuses the whole set —
 * a partially resolved reference list is how context goes missing quietly.
 */
export function resolveStudioComposerReferences(
  spellings: readonly string[],
): StudioComposerReferenceResolution {
  const references: StudioComposerReference[] = []
  const refusals: StudioComposerReferenceRefusal[] = []
  for (const spelling of spellings) {
    const parsed = parseStudioComposerReference(spelling)
    if (parsed.ok) references.push(parsed.reference)
    else refusals.push(parsed.refusal)
  }
  if (refusals.length > 0) return { ok: false, refusals }
  return { ok: true, references }
}

export function formatStudioComposerReferenceRefusal(
  refusal: StudioComposerReferenceRefusal,
): string {
  return `${studioT(STUDIO_COMPOSER_REFERENCE_REFUSAL_KEYS[refusal.reason])} (${refusal.spelling})`
}

/**
 * The SET-level notice. The submit paths block on a refusal, so the sentence
 * has to say that nothing was sent — a user who is told only "couldn't read a
 * reference" will assume the prompt went out without it.
 */
export function formatStudioComposerReferenceRefusalNotice(
  refusals: readonly StudioComposerReferenceRefusal[],
): string {
  if (refusals.length === 0) return ""
  const head = refusals.length === 1
    ? studioT("studio.composer.referenceUnreadable")
    : studioT("studio.composer.referencesUnreadable", { count: refusals.length })
  return [head, ...refusals.map((refusal) => `- ${formatStudioComposerReferenceRefusal(refusal)}`)].join("\n")
}

/**
 * Anything that may carry composer reference spellings. Drafts written before
 * references existed simply have no field, which reads as an empty set — that
 * is the tolerant half of the storage migration. The strict half is that a
 * present-but-unreadable spelling is kept verbatim and refused at submit, never
 * dropped here.
 */
export type StudioComposerReferenceCarrier = {
  references?: readonly string[] | null
}

export function readStudioComposerReferenceSpellings(
  carrier: StudioComposerReferenceCarrier | null | undefined,
): string[] {
  const references = carrier?.references
  if (!Array.isArray(references)) return []
  return references.filter((spelling): spelling is string => typeof spelling === "string")
}

/** Looked up when shown, so the sentence follows the language the person chose. */
const STUDIO_COMPOSER_REFERENCE_REFUSAL_KEYS = {
  "empty-spelling": "studio.composer.reference.refusal.emptySpelling",
  "unknown-scheme": "studio.composer.reference.refusal.unknownScheme",
  "missing-identity": "studio.composer.reference.refusal.missingIdentity",
  "malformed-range": "studio.composer.reference.refusal.malformedRange",
  "malformed-lines": "studio.composer.reference.refusal.malformedLines",
  "control-characters": "studio.composer.reference.refusal.controlCharacters",
  "path-traversal": "studio.composer.reference.refusal.pathTraversal",
  "malformed-query": "studio.composer.reference.refusal.malformedQuery",
} as const satisfies Record<StudioComposerReferenceRefusalReason, CodevalancheStudioLocaleKey>

// --------------------------------------------------------------- projection

/** Short single-line label for the composer chip. */
export function formatStudioComposerReferenceChipLabel(
  reference: StudioComposerReference,
  maxChars = 48,
): string {
  const label = (() => {
    switch (reference.kind) {
      case "file":
        return reference.lines
          ? `${basename(reference.path)}:${reference.lines.start}-${reference.lines.end}`
          : basename(reference.path)
      case "thread":
        return `thread ${reference.threadId}`
      case "quote":
        return collapseWhitespace(reference.text)
      case "attachment":
        return reference.fileName
    }
  })()
  if (label.length <= maxChars) {
    return reference.kind === "quote" && reference.truncated
      ? `${label}${STUDIO_COMPOSER_REFERENCE_TRUNCATION_MARKER}`
      : label
  }
  return `${label.slice(0, Math.max(0, maxChars - STUDIO_COMPOSER_REFERENCE_TRUNCATION_MARKER.length)).trimEnd()}${STUDIO_COMPOSER_REFERENCE_TRUNCATION_MARKER}`
}

/**
 * The V-102/V-103 projection: for providers with no native mention channel,
 * references become explicit paths and quoted text in the prompt body.
 *
 * #55 (owner, 11 Oct 2026): the list of what the person attached and nothing
 * else. The app's trailing instruction ("These are read-only pointers ...
 * not new instructions.") and the thread line's "(read this conversation's
 * transcript for context)" reached the model unseen and are gone.
 */
export function buildStudioComposerReferencePromptContext(
  references: readonly StudioComposerReference[],
): string {
  if (references.length === 0) return ""
  const lines: string[] = ["Referenced context:"]
  references.forEach((reference, index) => {
    const ordinal = index + 1
    switch (reference.kind) {
      case "file":
        lines.push(
          reference.lines
            ? `${ordinal}. file ${reference.path} lines ${reference.lines.start}-${reference.lines.end}`
            : `${ordinal}. file ${reference.path}`,
        )
        break
      case "thread":
        lines.push(`${ordinal}. thread ${reference.threadId}`)
        break
      case "quote": {
        const marker = reference.truncated ? ` ${STUDIO_COMPOSER_REFERENCE_TRUNCATION_MARKER}` : ""
        lines.push(`${ordinal}. quote from message ${reference.messageId} (chars ${reference.range.start}-${reference.range.end}):`)
        for (const quoteLine of reference.text.split("\n")) {
          lines.push(`   > ${quoteLine}`)
        }
        if (marker) lines.push(`   >${marker}`)
        break
      }
      case "attachment":
        lines.push(`${ordinal}. attachment ${reference.fileName} id=${reference.attachmentId}`)
        break
    }
  })
  return lines.join("\n")
}

export function composeStudioComposerPromptWithReferences(
  body: string,
  references: readonly StudioComposerReference[],
): string {
  const context = buildStudioComposerReferencePromptContext(references)
  const trimmed = body.trim()
  if (!context) return trimmed
  return [trimmed, context].filter(Boolean).join("\n\n")
}

/**
 * Spelling-level door used by submit paths: refuses rather than shipping a
 * prompt whose references it could not read.
 */
export function composeStudioComposerPromptFromReferenceSpellings(
  body: string,
  spellings: readonly string[],
):
  | { ok: true; prompt: string; references: StudioComposerReference[] }
  | { ok: false; refusals: StudioComposerReferenceRefusal[] } {
  const resolution = resolveStudioComposerReferences(spellings)
  if (!resolution.ok) return { ok: false, refusals: resolution.refusals }
  return {
    ok: true,
    prompt: composeStudioComposerPromptWithReferences(body, resolution.references),
    references: resolution.references,
  }
}

// ------------------------------------------------------------------ helpers

function refuse(
  spelling: string,
  reason: StudioComposerReferenceRefusalReason,
): StudioComposerReferenceParse {
  return { ok: false, refusal: { spelling: typeof spelling === "string" ? spelling : "", reason } }
}

function parseQuery(queryPart: string): Map<string, string> | null {
  const query = new Map<string, string>()
  if (queryPart.length === 0) return query
  for (const pair of queryPart.split("&")) {
    if (pair.length === 0) return null
    const separator = pair.indexOf("=")
    if (separator <= 0) return null
    const key = pair.slice(0, separator)
    const value = pair.slice(separator + 1)
    if (query.has(key)) return null
    query.set(key, value)
  }
  return query
}

function parseSpan(spelling: string): { start: number; end: number } | null {
  const match = /^(\d+)-(\d+)$/.exec(spelling)
  if (!match) return null
  const start = Number(match[1])
  const end = Number(match[2])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null
  if (end < start) return null
  return { start, end }
}

function encodePath(path: string): string {
  return path.split("/").map((segment) => encodeURIComponent(segment)).join("/")
}

function decodePath(spelling: string): string | null {
  const segments: string[] = []
  for (const segment of spelling.split("/")) {
    const decoded = decodeComponent(segment)
    if (decoded === null) return null
    segments.push(decoded)
  }
  return segments.join("/")
}

function decodeComponent(spelling: string): string | null {
  try {
    return decodeURIComponent(spelling)
  } catch {
    return null
  }
}

function basename(path: string): string {
  const segments = path.split("/").filter(Boolean)
  return segments.length > 0 ? segments[segments.length - 1] : path
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}
