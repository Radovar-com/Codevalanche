/**
 * codevalancheDesktopCliVersionPolicy.ts
 *
 * UI vocabulary for the compatibility verdict returned by Rust.
 *
 * The governing rule here is that Codevalanche may only assert a minimum when a real
 * authority for it exists in this repository. Inventing a threshold would make
 * Settings lie in the most damaging direction: telling a user to upgrade a
 * perfectly working CLI. Where no authority exists the verdict is
 * `not_asserted` and the detected version is still shown.
 *
 * The native `codevalanche-cli-discovery` crate owns parsing and policy. This pure
 * module deliberately retains only the wire-shaped type and presentation copy
 * used by React; it is not a second authority.
 *
 *   The Codex CLI execution boundary refuses to run any vendored codex
 *   binary whose SHA-256 differs from `resolveCodevalancheDesktopCodexCliTrustedCliSha256`.
 *   That pin admits exactly one build, recorded under the label
 *   `CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CLI_VERSION`. The enforcement
 *   is the hash; the version string is the label for it. The pin therefore
 *   applies to the *vendored* binary Codevalanche executes, and says nothing about a
 *   codex CLI the user installed on PATH — that one gets `not_asserted`.
 *
 * PURE module: no `node:` imports, no spawning and no compatibility decisions.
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

/** The message the UI prints when Codevalanche has no ground to assert a minimum. */
export const CODEVALANCHE_DESKTOP_CLI_COMPATIBILITY_NOT_ASSERTED = "compatibility not asserted"

/** Short phrase for the compatibility column. */
export function describeCodevalancheDesktopCliCompatibility(
  compatibility: CodevalancheDesktopCliCompatibility,
): string {
  if (compatibility.kind === "not_asserted") {
    return `${CODEVALANCHE_DESKTOP_CLI_COMPATIBILITY_NOT_ASSERTED} — ${compatibility.reason}`
  }
  if (compatibility.kind === "version_unreadable") return compatibility.reason
  if (compatibility.kind === "supported") {
    return `Meets ${compatibility.requirement} required by ${compatibility.authority}.`
  }
  return `${compatibility.detectedVersion} does not meet ${compatibility.requirement} required by ${compatibility.authority}.`
}
