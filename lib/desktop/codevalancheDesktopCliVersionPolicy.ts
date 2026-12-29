/**
 * The compatibility verdict the native `codevalanche-cli-discovery` crate answers.
 * That crate owns the parsing and the policy. A minimum is only asserted where a
 * real authority for it exists; everywhere else the verdict is `not_asserted`.
 */
export type CodevalancheDesktopCliCompatibility =
  /** No authority exists for this CLI; the detected version is still reported. */
  | { readonly kind: "not_asserted"; readonly reason: string }
  /** An authority exists but no version could be read to judge against it. */
  | { readonly kind: "version_unreadable"; readonly reason: string }
  | {
    readonly kind: "supported"
    readonly requirement: string
    readonly authority: string
    readonly detectedVersion: string
  }
  | {
    readonly kind: "unsupported"
    readonly requirement: string
    readonly authority: string
    readonly detectedVersion: string
  }
