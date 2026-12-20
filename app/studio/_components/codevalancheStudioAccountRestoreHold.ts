/**
 * Whether the boot gate must stay up because the shell is still restoring the
 * account session.
 *
 * WHAT THIS IS FOR (measured, owner's `main.log`, 12 boots, 2026-09-11).
 * `restore_at_boot` re-establishes the stored session off the main thread and
 * the window navigates to `/studio` without waiting for it, so the Studio is
 * interactive well before the account lands: `boot.studio.did-finish-load` at
 * +839 … +15 551 ms against `account session restored` at +4 530 … +10 740 ms.
 * On the 17:32 boot that is 3 691 ms in which the composer is painted for the
 * Guest tenant — whose `lastModelPreference` is `null`, while the account's is
 * `codex:gpt-5.6-luna` — and every panel under it polls a Guest workspace.
 *
 * The fix is not a new gate. The boot gate already exists, already has a
 * register a surface can hold, and already gives up after
 * `CODEVALANCHE_STUDIO_BOOT_GATE_LIMIT_MS`. All that was missing is the shell
 * SAYING that the identity is not yet known, which it now does with a
 * `restoring` phase published before the navigation and readable from
 * `accountAuth.getState` by a chrome that mounts after the frame went out.
 *
 * THE BOUND IS NOT REMOVED AND MUST NOT BE. What CHANGED with box 4 of the
 * session lot is what its expiry means: a bound that passes while the shell is
 * still restoring no longer reveals the Guest Studio, it reveals an explained
 * unavailability with a retry, and Guest stays a choice the user makes. See
 * `resolveCodevalancheStudioBootOutcome` in `boot/codevalancheStudioBootGateModel.ts`.
 *
 * Kept out of the .tsx so the node suite can import it without a JSX loader,
 * following `boot/codevalancheStudioBootGateModel.ts`.
 */

/** The id the chrome registers its restore hold under. */
export const CODEVALANCHE_STUDIO_ACCOUNT_RESTORE_HOLD_ID = "account-restore"

/** The shape of an `accountAuth` state frame, as much of it as this reads. */
export type CodevalancheStudioAccountRestoreFrame = {
  phase?: unknown
} | null | undefined

export type CodevalancheStudioAccountRestoreHoldDecision = "hold" | "release"

/**
 * `hold` only for the one phase that means "a restore is running".
 *
 * Everything else releases, INCLUDING a frame this build does not recognise and
 * a host that publishes no phase at all. A hold that is never released is a
 * six-second logo, so the rule is deliberately asymmetric: the only way to keep
 * the gate up is a positive statement from the shell that it is working on it.
 */
export function decideCodevalancheStudioAccountRestoreHold(
  frame: CodevalancheStudioAccountRestoreFrame,
): CodevalancheStudioAccountRestoreHoldDecision {
  if (!frame || typeof frame !== "object") return "release"
  return (frame as { phase?: unknown }).phase === "restoring" ? "hold" : "release"
}
