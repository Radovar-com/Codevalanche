/**
 * Which line the Studio's account strip shows, as a pure function of the two
 * things that can make the identity on screen less than a live answer.
 *
 * WHY THIS EXISTS (plan Lot 1, box 2b). "UI keeps the known identity with a
 * revalidating state without turning it into permitted access" has a silent
 * failure mode that the app was in: the sidebar and the Settings account card
 * went on naming the account while every protected route answered 503, and
 * nothing on screen said so. Keeping the name is right — dropping to Guest is
 * what the owner's logs call "it logged me out again" — but keeping it without
 * saying anything makes an unavailability look like access.
 *
 * Kept out of the .tsx so the node suite can import it without a JSX loader,
 * following `codevalancheStudioAccountRestoreHold.ts`.
 */

import type { CodevalancheSessionStatus } from "@/lib/codevalanche/session/codevalancheSessionStore.ts"
// Relative: a value the node suite has to resolve without a bundler.
import { CODEVALANCHE_STUDIO_BOOT_GATE_RESTORE_LIMIT_MS } from "./boot/codevalancheStudioBootGateModel.ts"

export type CodevalancheStudioSessionBannerLine = "offline-grace" | "revalidating" | "none"

/**
 * #12: HOW LONG AN OFFLINE FRAME STANDS BEFORE THE STRIP SAYS SO.
 *
 * Every boot with a stored account publishes the identity from the local
 * snapshot first, as a `success` frame with `offline.active: true`, and the
 * online confirmation replaces it 1.6-2.2 s later (owner's boots, 10 Oct). A
 * renewal that really was deferred leaves that SAME frame in place, so the
 * frame alone cannot say which it is; only time can. The window is the
 * product's existing bound for a restore (the boot gate's, measured
 * 4.5-10.7 s for full online restores), so a confirmation that arrives inside
 * it never shows "Working offline" for a second and then takes it back.
 */
export const CODEVALANCHE_STUDIO_OFFLINE_BANNER_SETTLE_MS = CODEVALANCHE_STUDIO_BOOT_GATE_RESTORE_LIMIT_MS

/**
 * `offline-grace` wins when both apply: the grace window is an operator-approved
 * state with its own rules and its own expiry, and it is the more specific
 * statement about why the identity is not being confirmed right now.
 *
 * Only the two statuses that KEEP an identity produce a line. `expired`,
 * `revoked` and `signed-out` publish no session at all, so the welcome screen —
 * not a banner over a Studio that is no longer anybody's — is what the user
 * gets, and `authenticated`/`restoring` have nothing to explain.
 *
 * While an offline frame is younger than the window above, nothing is said at
 * all: the shell is still confirming the identity the strip would describe.
 */
export function decideCodevalancheStudioSessionBanner(input: {
  readonly offlineGraceActive: boolean
  /** The offline frame has stood for `CODEVALANCHE_STUDIO_OFFLINE_BANNER_SETTLE_MS`. */
  readonly offlineGraceSettled: boolean
  readonly sessionStatus: CodevalancheSessionStatus
  /**
   * The unconfirmed status has stood for
   * `CODEVALANCHE_STUDIO_SESSION_UNCONFIRMED_BANNER_SETTLE_MS`. Omitted means
   * settled (callers that only ask what the status means).
   */
  readonly sessionUnconfirmedSettled?: boolean
}): CodevalancheStudioSessionBannerLine {
  if (input.offlineGraceActive) return input.offlineGraceSettled ? "offline-grace" : "none"
  if (!isCodevalancheStudioSessionUnconfirmed(input.sessionStatus)) return "none"
  return input.sessionUnconfirmedSettled === false ? "none" : "revalidating"
}

/** The two statuses that keep an identity on screen without confirming it. */
export function isCodevalancheStudioSessionUnconfirmed(status: CodevalancheSessionStatus): boolean {
  return status === "temporarily-unavailable" || status === "revalidating"
}

/**
 * OWNER, 8 NOV 2026: "Reconnecting to your account" over a session that was
 * fine. One slow or refused read while agents were busy put the strip up, and
 * the store's own retry (2 s, 4 s, 8 s, ...) confirms the identity again a few
 * seconds later. The strip now speaks only when the identity has stayed
 * unconfirmed this long: long enough for those retries to land, short enough
 * that a real outage is still named before anything protected is tried.
 */
export const CODEVALANCHE_STUDIO_SESSION_UNCONFIRMED_BANNER_SETTLE_MS = 20_000

/**
 * UPF 1.4: HOW LONG BEFORE THE END OF THE OFFLINE WINDOW THE STRIP WARNS.
 *
 * The offline window is finite (30 days since the last ONLINE sign-in,
 * `account-offline-policy.cjs`), and when it ends the account asks for the
 * internet once. That must never be a surprise in the middle of work, so the
 * strip names the end for the whole window and, in its last three days, turns
 * into a warning with the moment to reconnect by. Three days is generous for
 * the normal case (anyone who comes online even briefly restarts the clock) and
 * short enough that a 30-day window is not a warning for all of its life.
 */
export const CODEVALANCHE_STUDIO_OFFLINE_GRACE_WARNING_MS = 3 * 24 * 60 * 60 * 1000

export type CodevalancheStudioOfflineGraceExpiry =
  | { readonly kind: "none" }
  /** The end is known and still far; `warnAtMs` is when it becomes `ending-soon`. */
  | { readonly kind: "until"; readonly graceUntilMs: number; readonly warnAtMs: number }
  | { readonly kind: "ending-soon"; readonly graceUntilMs: number }

/**
 * What the offline strip says about the end of the window. Nothing when the
 * shell did not send an end, sent an unreadable one, or one already past (the
 * shell then asks for sign-in itself; the strip never invents a deadline).
 */
export function decideCodevalancheStudioOfflineGraceExpiry(input: {
  readonly graceUntil: string | null | undefined
  readonly nowMs: number
}): CodevalancheStudioOfflineGraceExpiry {
  const graceUntilMs = typeof input.graceUntil === "string" ? Date.parse(input.graceUntil) : Number.NaN
  if (!Number.isFinite(graceUntilMs) || graceUntilMs <= input.nowMs) return { kind: "none" }
  const warnAtMs = graceUntilMs - CODEVALANCHE_STUDIO_OFFLINE_GRACE_WARNING_MS
  return input.nowMs >= warnAtMs ? { kind: "ending-soon", graceUntilMs } : { kind: "until", graceUntilMs, warnAtMs }
}
