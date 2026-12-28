/** Frozen reader: the product reads this output in Rust. Change it only with the wire itself. */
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

const CODEVALANCHE_DESKTOP_FILE_CONTAINMENT_OUTCOMES = ["allowed", "refused", "usage"] as const

type CodevalancheDesktopFileContainmentOutcome =
  (typeof CODEVALANCHE_DESKTOP_FILE_CONTAINMENT_OUTCOMES)[number]

export type CodevalancheDesktopFileContainmentVerdict =
  | {
      readonly outcome: "allowed"
      readonly code: null
      readonly detail: string
    }
  | {
      readonly outcome: "refused"
      readonly code: CodevalancheDesktopFileContainmentRefusalCode
      readonly detail: string
    }
  | {
      readonly outcome: "usage"
      readonly code: null
      readonly detail: string
    }

type CodevalancheDesktopFileContainmentTaxonomy = {
  readonly refusalCodes: readonly CodevalancheDesktopFileContainmentRefusalCode[]
}

function readContainmentRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function isCodevalancheDesktopFileContainmentOutcome(
  value: unknown,
): value is CodevalancheDesktopFileContainmentOutcome {
  return (CODEVALANCHE_DESKTOP_FILE_CONTAINMENT_OUTCOMES as readonly unknown[]).includes(value)
}

export function readCodevalancheDesktopFileContainmentVerdict(
  value: unknown,
): CodevalancheDesktopFileContainmentVerdict | null {
  const record = readContainmentRecord(value)
  if (!record) return null

  const outcome = record.outcome
  if (!isCodevalancheDesktopFileContainmentOutcome(outcome)) return null

  const detail = record.detail
  if (typeof detail !== "string") return null

  if (outcome === "refused") {
    const code = record.code
    if (typeof code !== "string") return null
    if (!(CODEVALANCHE_DESKTOP_FILE_CONTAINMENT_REFUSAL_CODES as readonly string[]).includes(code)) return null
    if (detail.trim() === "") return null
    return { outcome: "refused", code: code as CodevalancheDesktopFileContainmentRefusalCode, detail }
  }

  if (record.code !== null) return null
  return { outcome, code: null, detail }
}

export function codevalancheDesktopFileContainmentPermitted(value: unknown): boolean {
  return readCodevalancheDesktopFileContainmentVerdict(value)?.outcome === "allowed"
}

export function readCodevalancheDesktopFileContainmentTaxonomy(
  value: unknown,
): CodevalancheDesktopFileContainmentTaxonomy | null {
  const record = readContainmentRecord(value)
  if (!record) return null
  const declared = record.refusalCodes
  if (!Array.isArray(declared)) return null
  if (declared.some((code) => typeof code !== "string" || code.trim() === "")) return null
  const unique = new Set(declared as readonly string[])
  if (unique.size !== declared.length) return null

  const known = new Set<string>(CODEVALANCHE_DESKTOP_FILE_CONTAINMENT_REFUSAL_CODES)
  if (unique.size !== known.size) return null
  for (const code of unique) {
    if (!known.has(code)) return null
  }
  return { refusalCodes: [...(declared as readonly CodevalancheDesktopFileContainmentRefusalCode[])] }
}
