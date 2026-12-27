import { isAccountState } from "../../../../lib/generated/contracts/account-state-view.ts"

/**
 * "The stored account could not be re-established", as a pure question about a
 * frame.
 *
 * Kept out of the .tsx so the node suite can import it without a JSX loader,
 * following `codevalancheStudioBootGateModel.ts`. The surface that renders the
 * answer is `CodevalancheStudioAccountRestoreNotice.tsx`.
 */

export type CodevalancheStudioAccountAuthFrame = {
  readonly phase?: unknown
  readonly mode?: unknown
  readonly errorCode?: unknown
}

export type CodevalancheStudioAccountRestoreFailure = {
  /** The shell's own code, or null when it named none this build understands. */
  readonly errorCode: string | null
}

/**
 * NARROW ON PURPOSE. A failed SIGN-IN is the welcome modal's business and
 * already has a screen; this is only about the restore that runs at boot with
 * nobody watching, which is the one whose failure had nowhere to appear.
 *
 * The shell's sequence for a boot with a staged offline session is
 * `["restoring", "success", "error"]`, so only the terminal frame answers yes.
 */
export function readCodevalancheStudioAccountRestoreFailure(
  frame: CodevalancheStudioAccountAuthFrame | null | undefined,
): CodevalancheStudioAccountRestoreFailure | null {
  if (!isAccountState(frame) || frame.phase !== "error" || frame.mode !== "restore") return null
  return { errorCode: typeof frame.errorCode === "string" && frame.errorCode ? frame.errorCode : null }
}
