/**
 * THE CONTAINED-FILE-OPERATION WIRE CONTRACT.
 *
 * Codevalanche performs some file work through an out-of-process containment broker: a
 * separate process that is handed a grant (a root plus an access mode), asked for
 * ONE operation, and answers with a single typed verdict line. This module is the
 * TypeScript door for that answer.
 *
 * WHY A DOOR IS NEEDED AT ALL. The dangerous direction is not "a refusal was
 * misread as a refusal" — it is "something unreadable was read as a permission".
 * A broker line that is truncated, half-written, emitted by an older build, or not
 * JSON at all must never become `allowed` on this side of the boundary. So every
 * reader here returns `null` for anything it cannot positively prove well formed,
 * and {@link codevalancheDesktopFileContainmentPermitted} — the only function that ever
 * answers "yes, this went through" — is true for exactly one shape: a verdict that
 * parsed AND said `allowed`. There is deliberately no boolean input anywhere; a
 * caller cannot accidentally default to permission.
 *
 * THE TWO CROSS-FIELD LAWS, which are what make this more than a shape check:
 *   1. A verdict that permitted the operation must carry NO denial reason, and a
 *      verdict that denied it must carry one. `{"outcome":"allowed","code":
 *      "path.escapes_root"}` is not a permissive answer with a stale field — it is
 *      an answer whose two halves disagree, and nothing downstream can safely pick
 *      a half. It is refused.
 *   2. A refusal must be able to say why in text as well as in code. A denial the
 *      product cannot explain to the person it happened to is unauditable.
 *
 * WHY THE TAXONOMY IS CHECKED FOR EXACT EQUALITY. A broker publishes the set of
 * reasons it can produce ({@link readCodevalancheDesktopFileContainmentTaxonomy}). This
 * module refuses any taxonomy that is not exactly
 * {@link CODEVALANCHE_DESKTOP_FILE_CONTAINMENT_REFUSAL_CODES}, in both directions, and
 * that strictness is the point:
 *   - a code the broker declares but this module does not know is a refusal the
 *     product would one day receive and be unable to render;
 *   - a code this module knows but the broker does not declare is a defence the
 *     product believes exists and the broker never performs — the more dangerous
 *     of the two, because it is silent.
 * A vocabulary drift on either side is therefore a loud failure at the door rather
 * than an unrenderable string in a dialog, or a containment guarantee that quietly
 * stopped being true.
 */

/**
 * Every reason a contained file operation can be denied.
 *
 * The `grant.*` reasons are about authority — no grant, an unreadable grant, a root
 * that is not usable, or a write attempted under a read-only grant. The `path.*`
 * reasons are about the candidate path itself, and they are Windows-shaped on
 * purpose: reserved device names, alternate data streams, trailing dots and spaces,
 * reparse points and hard links are all ways a name that looks contained resolves
 * to something that is not. `io.error` is the fail-closed catch-all: an operating
 * system error denies, it never falls through to permission.
 */
export const CODEVALANCHE_DESKTOP_FILE_CONTAINMENT_REFUSAL_CODES = [
  "grant.absent",
  "grant.unparsable",
  "grant.root_unavailable",
  "grant.read_only",
  "path.empty",
  "path.parent_traversal",
  "path.absolute",
  "path.unc_or_verbatim",
  "path.alternate_data_stream",
  "path.reserved_device_name",
  "path.illegal_character",
  "path.trailing_dot_or_space",
  "path.reparse_point",
  "path.hard_link",
  "path.escapes_root",
  "io.error",
] as const

type CodevalancheDesktopFileContainmentRefusalCode =
  (typeof CODEVALANCHE_DESKTOP_FILE_CONTAINMENT_REFUSAL_CODES)[number]

/**
 * What a broker can answer.
 *
 * `usage` is separate from `refused` deliberately: it means the REQUEST was
 * malformed, so nothing was ever decided about containment. Folding it into
 * `refused` would let a caller log "the path was denied" when in truth the broker
 * never looked at a path — and folding it into `allowed` would be catastrophic.
 */
const CODEVALANCHE_DESKTOP_FILE_CONTAINMENT_OUTCOMES = ["allowed", "refused", "usage"] as const

type CodevalancheDesktopFileContainmentOutcome =
  (typeof CODEVALANCHE_DESKTOP_FILE_CONTAINMENT_OUTCOMES)[number]

/** A well-formed verdict for one contained operation. */
export type CodevalancheDesktopFileContainmentVerdict =
  | {
      readonly outcome: "allowed"
      readonly code: null
      /** What the operation produced, e.g. the bytes read or the resolved path. May legitimately be empty (an empty directory listing). */
      readonly detail: string
    }
  | {
      readonly outcome: "refused"
      readonly code: CodevalancheDesktopFileContainmentRefusalCode
      /** Why, in text a person can act on. Never blank for a refusal. */
      readonly detail: string
    }
  | {
      readonly outcome: "usage"
      readonly code: null
      /** What was wrong with the request itself. */
      readonly detail: string
    }

/** The reason vocabulary a broker publishes about itself. */
type CodevalancheDesktopFileContainmentTaxonomy = {
  readonly refusalCodes: readonly CodevalancheDesktopFileContainmentRefusalCode[]
}

function readContainmentRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/** Membership in the outcome vocabulary, as a narrowing so no cast is needed downstream. */
function isCodevalancheDesktopFileContainmentOutcome(
  value: unknown,
): value is CodevalancheDesktopFileContainmentOutcome {
  return (CODEVALANCHE_DESKTOP_FILE_CONTAINMENT_OUTCOMES as readonly unknown[]).includes(value)
}

/**
 * Reads one untrusted verdict line from a containment broker.
 *
 * Returns `null` for anything that is not provably a well-formed verdict — a
 * non-object, an outcome outside the vocabulary, a refusal code this build does not
 * know, a non-string detail, or either half of the two cross-field laws above being
 * broken. A `null` return means "no verdict was read", which callers must treat as
 * denial; it never means "probably fine".
 */
export function readCodevalancheDesktopFileContainmentVerdict(
  value: unknown,
): CodevalancheDesktopFileContainmentVerdict | null {
  const record = readContainmentRecord(value)
  if (!record) return null

  const outcome = record.outcome
  if (!isCodevalancheDesktopFileContainmentOutcome(outcome)) return null

  // `detail` is a string in every case, but it is only REQUIRED to say something
  // when the answer is a denial: an allowed listing of an empty directory has
  // nothing to report, and blanking that out would be a legal answer.
  const detail = record.detail
  if (typeof detail !== "string") return null

  if (outcome === "refused") {
    const code = record.code
    if (typeof code !== "string") return null
    if (!(CODEVALANCHE_DESKTOP_FILE_CONTAINMENT_REFUSAL_CODES as readonly string[]).includes(code)) return null
    if (detail.trim() === "") return null
    return { outcome: "refused", code: code as CodevalancheDesktopFileContainmentRefusalCode, detail }
  }

  // Law 1, the permissive direction: an answer that did not deny must not carry a
  // denial reason. `undefined` is refused as well as a string — a field that is
  // absent is a field a truncated or older writer may simply have failed to emit,
  // and this door does not guess.
  if (record.code !== null) return null
  return { outcome, code: null, detail }
}

/**
 * The ONLY function in this module that answers "the operation went through".
 *
 * Takes the raw untrusted value rather than a parsed verdict on purpose: if the
 * parse were the caller's job, a caller could skip it, and "unparsed" would silently
 * become "permitted" at exactly the boundary where that is most expensive.
 */
export function codevalancheDesktopFileContainmentPermitted(value: unknown): boolean {
  return readCodevalancheDesktopFileContainmentVerdict(value)?.outcome === "allowed"
}

/**
 * Reads a broker's published refusal vocabulary and refuses any drift from
 * {@link CODEVALANCHE_DESKTOP_FILE_CONTAINMENT_REFUSAL_CODES}. See this module's header
 * for why equality rather than containment: drift in either direction is a defect,
 * and only one of the two is visible later.
 */
export function readCodevalancheDesktopFileContainmentTaxonomy(
  value: unknown,
): CodevalancheDesktopFileContainmentTaxonomy | null {
  const record = readContainmentRecord(value)
  if (!record) return null
  const declared = record.refusalCodes
  if (!Array.isArray(declared)) return null
  if (declared.some((code) => typeof code !== "string" || code.trim() === "")) return null
  const unique = new Set(declared as readonly string[])
  // A duplicate is not harmless noise: it means the writer built this list from
  // something other than its own enumeration, so the list is not evidence of what
  // the broker can produce.
  if (unique.size !== declared.length) return null

  const known = new Set<string>(CODEVALANCHE_DESKTOP_FILE_CONTAINMENT_REFUSAL_CODES)
  if (unique.size !== known.size) return null
  for (const code of unique) {
    if (!known.has(code)) return null
  }
  return { refusalCodes: [...(declared as readonly CodevalancheDesktopFileContainmentRefusalCode[])] }
}
