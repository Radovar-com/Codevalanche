/**
 * The boot gate's decision, as a pure function of what is still outstanding.
 *
 * WHY A GATE AT ALL (owner, 2026-09-11). Launching used to show a window whose
 * first frame was a fake Studio — a rail, a sidebar column and a main pane drawn
 * as grey blocks, with an accent rail sweeping the foot of the title strip —
 * followed by a spinner while the session read settled, followed by real chrome
 * with skeleton rows inside it. Three different "still loading" vocabularies in
 * the first four seconds, none of which the user can do anything with. The owner
 * asked for one: the window at its normal size, the mark centred on it, a slow
 * breath, and nothing else until the whole experience can arrive at once.
 *
 * Kept out of the .tsx so the node suite can import it without a JSX loader,
 * following `codevalancheWindowControlsModel.ts`.
 */

/**
 * `covering` — the mark is on screen and the app behind it is inert.
 * `revealing` — readiness fired; the gate is fading and no longer takes input.
 * `revealed` — the gate is gone from the tree. Terminal: a boot happens once.
 */
export type CodevalancheStudioBootGatePhase = "covering" | "revealing" | "revealed"

/**
 * The hard upper bound on the gate.
 *
 * A gate that waits for a signal that never arrives is a permanent logo, which
 * is strictly worse than the skeleton it replaced: the skeleton at least did not
 * claim the application would finish. Six seconds is past the 4.3 s the cold
 * boot measured in `window/mod.rs` for readiness, and short enough that a
 * refused API turns into the real error or empty state while the user is still
 * looking at the window rather than after they have given up on it.
 */
export const CODEVALANCHE_STUDIO_BOOT_GATE_LIMIT_MS = 6_000

/**
 * The bound while the shell says it is re-establishing the stored account.
 *
 * THE ONE CASE WHERE GIVING UP IS WORSE THAN WAITING. Every other timeout turns
 * the cover into the real error or empty state, which the user can act on. This
 * one turns it into the GUEST Studio — the wrong tenant, the wrong workspaces,
 * the account's model preference unapplied — which is then swapped out under
 * them a few seconds later. The measured restores ran 4 530-10 740 ms on the
 * owner's twelve boots of 2026-09-11/12, so the six-second bound was landing in
 * the middle of the distribution.
 *
 * It applies ONLY while the shell has positively said a restore is running, and
 * the shell now establishes the session from the local snapshot first, so this
 * is the fallback for a boot where that could not be done (no checkpoint
 * stored, or an offline grace window that has run out) — the one boot where the
 * user genuinely must wait for the network before anything is theirs.
 */
export const CODEVALANCHE_STUDIO_BOOT_GATE_RESTORE_LIMIT_MS = 12_000

/** The bound to run this boot under. */
export function resolveCodevalancheStudioBootGateLimitMs(
  input: { readonly restoring: boolean },
): number {
  return input.restoring
    ? CODEVALANCHE_STUDIO_BOOT_GATE_RESTORE_LIMIT_MS
    : CODEVALANCHE_STUDIO_BOOT_GATE_LIMIT_MS
}

/** How long the cover takes to fade once readiness fires. */
export const CODEVALANCHE_STUDIO_BOOT_GATE_FADE_MS = 200

/**
 * #12: the mask the cover's mark is painted through (`app/globals.css`,
 * `.codevalanche-boot-gate__mark`), named once so the Studio layout can ask for
 * it with the document head. Chromium paints a masked element only once its
 * mask has loaded, and every boot is a new origin, so the file was fetched cold
 * at the cover's first style pass: the skeleton's mark vanished at the swap and
 * came back when the SVG arrived. Measured in Playwright's Chromium (stylesheet
 * 250 ms, mask 60 ms): first frame without the mark, then with it; with a CORS
 * preload the first frame already carries it. CORS because the mask fetch is
 * (`sec-fetch-mode: cors`), and a no-cors preload is not reused.
 */
export const CODEVALANCHE_STUDIO_BOOT_GATE_MARK_URL = "/codevalanche-mark.svg"

/**
 * The picture-only allowance for deferred first-surface reads.
 *
 * Identity admission remains essential and is unaffected. Once the session is
 * settled and every essential hold has released, sidebar/appearance reads get
 * one short chance to avoid a visual snap; after this bound they continue
 * progressively behind the revealed Studio instead of hiding a usable
 * composer for every workspace in the profile.
 */
export const CODEVALANCHE_STUDIO_BOOT_GATE_DEFERRED_GRACE_MS = 250

/**
 * What a hold is allowed to block.
 *
 * `essential` — the first surface cannot be USED until this answers. Identity
 *   admission is the only one today: a viewport whose tenant is still being
 *   re-established must not take a keystroke, because the composer, the draft
 *   store and the submit routing all belong to whoever it turns out to be.
 * `deferred` — the first surface cannot be SHOWN AT ONCE until this answers,
 *   which is a question about the picture, not about access. The shell's
 *   durable sidebar width and the sidebar's cross-workspace organizer read are
 *   both of this kind: a remote answer whose only job is that nothing snaps
 *   after the cover lifts. Measured 1 137 ms and 236 ms in Playwright dev on
 *   `80319ccec`, during which the composer was mounted, enabled and `inert`.
 *
 * Unlabelled holds are `essential`, so a surface that has not thought about the
 * question keeps exactly the behaviour it had.
 */
export type CodevalancheStudioBootHoldKind = "essential" | "deferred"

export type CodevalancheStudioBootHoldTraceEntry = {
  readonly id: string
  readonly kind: CodevalancheStudioBootHoldKind
  readonly heldAtMs: number
  readonly releasedAtMs: number | null
}

/** Flat, bounded boot evidence: no paths, titles, prompts, or nested payload. */
export function serializeCodevalancheStudioBootHoldTrace(
  entries: readonly CodevalancheStudioBootHoldTraceEntry[],
): string {
  const parts: string[] = []
  for (const entry of entries.slice(0, 8)) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(entry.id)) continue
    if (!Number.isFinite(entry.heldAtMs) || entry.heldAtMs < 0) continue
    if (entry.releasedAtMs !== null && (!Number.isFinite(entry.releasedAtMs) || entry.releasedAtMs < entry.heldAtMs)) continue
    const part = `${entry.id}:${entry.kind === "essential" ? "e" : "d"}:${Math.round(entry.heldAtMs)}/${entry.releasedAtMs === null ? "p" : Math.round(entry.releasedAtMs)}`
    if ([...parts, part].join(",").length > 480) break
    parts.push(part)
  }
  return parts.join(",")
}

export type CodevalancheStudioBootGateReadiness = {
  /**
   * `/api/codevalanche/auth/session` has answered — successfully or not. This
   * is the one signal the chrome cannot proceed without: until it settles the
   * shell does not know whether to render the Studio or the sign-in modal, and
   * showing either and then swapping is the flash the gate exists to remove.
   */
  readonly sessionSettled: boolean
  /**
   * How many surfaces are still holding the gate open. A hold is registered
   * before the holder's first paint and released exactly once, so zero means
   * "nothing that is on screen is still waiting for its first read".
   */
  readonly pendingHolds: number
  /**
   * How many of those are `essential`. Defaults to `pendingHolds` when the
   * caller does not separate them, which is what every pre-D7 caller did.
   */
  readonly pendingEssentialHolds?: number
  /** The one picture-only allowance for remaining deferred holds has elapsed. */
  readonly deferredGraceElapsed?: boolean
  /** The bound above has passed. */
  readonly timedOut: boolean
  /**
   * The shell still says a restore is RUNNING — it has published `restoring` and
   * has not published a settling frame. Distinct from `restoreSeen`: a restore
   * that finished (well or badly) is not running any more.
   */
  readonly restoreStillRunning?: boolean
}

/**
 * Whether the full experience may be revealed.
 *
 * The timeout wins over everything, including a session read that never
 * settled: see the constant above for why that is the whole point.
 *
 * DEPRECATED IN FAVOUR OF `resolveCodevalancheStudioBootOutcome`, which
 * separates the one timeout whose expiry must NOT reveal. Kept because "ready"
 * is still the right question for the phase machine, and the outcome answers it.
 */
export function isCodevalancheStudioBootReady(
  readiness: CodevalancheStudioBootGateReadiness,
): boolean {
  return resolveCodevalancheStudioBootOutcome(readiness) !== "cover"
}

/**
 * `cover` — keep the mark up; nothing is known yet.
 * `reveal` — hand over the real experience (or the real error/empty state).
 * `explain-unavailable` — the bound passed while the shell was STILL restoring:
 *   say so, and let the user retry or choose Guest.
 */
export type CodevalancheStudioBootOutcome = "cover" | "reveal" | "explain-unavailable"

/**
 * THE BOUND MUST NOT TURN AN UNFINISHED RESTORE INTO GUEST (plan Lot 1, box 4).
 *
 * `isCodevalancheStudioBootReady` used to answer `true` the instant the bound
 * passed, whatever the reason, and the chrome then rendered whatever the session
 * read had — which on a boot with a stored account is GUEST. The comment in
 * `codevalancheStudioAccountRestoreHold.ts` has admitted this since the hold was
 * written ("a restore that takes 10.7 s still reveals the Studio at 6 s, as
 * Guest"), and the plan names it as the gap: a temporary error must produce an
 * explained unavailability, not a silent demotion to the wrong tenant, and Guest
 * must never be the default.
 *
 * What separates the two cases is whether the restore is still RUNNING when the
 * bound passes. If the shell has settled — success, failure, or nothing stored —
 * the session read's answer is the truth and revealing it is right, including
 * when that answer is the welcome screen or a real error the user can act on.
 * If the shell is still working, the app knows an identity is coming and has no
 * business publishing somebody else's: the cover becomes an explanation with a
 * retry, and Guest stays available as a CHOICE.
 */
export function resolveCodevalancheStudioBootOutcome(
  readiness: CodevalancheStudioBootGateReadiness,
): CodevalancheStudioBootOutcome {
  if (readiness.timedOut) {
    return readiness.restoreStillRunning === true ? "explain-unavailable" : "reveal"
  }
  if (!readiness.sessionSettled) return "cover"
  const pendingEssentialHolds = readiness.pendingEssentialHolds ?? readiness.pendingHolds
  if (pendingEssentialHolds > 0) return "cover"
  if (readiness.pendingHolds === 0) return "reveal"
  return readiness.deferredGraceElapsed === true ? "reveal" : "cover"
}

/**
 * WHETHER THE IDENTITY UNDER THE FIRST SURFACE HAS BEEN ADMITTED.
 *
 * The session endpoint answering is not the same fact: on a boot with a stored
 * account it answers GUEST several seconds before the shell has re-established
 * the real tenant (`codevalancheStudioAccountRestoreHold.ts`). Everything that
 * asks a remote question ON BEHALF OF an identity — the model catalog first —
 * has to wait for this and not for the endpoint, or the first thing a boot does
 * is fetch somebody else's account's answer and then throw it away.
 */
export function isCodevalancheStudioIdentityAdmitted(
  readiness: Pick<CodevalancheStudioBootGateReadiness, "sessionSettled" | "restoreStillRunning">,
): boolean {
  return readiness.sessionSettled && readiness.restoreStillRunning !== true
}

/**
 * WHETHER THE FIRST SURFACE MAY TAKE INPUT — the same authority as the cover,
 * asked about the ESSENTIAL holds only (mandate §12.4).
 *
 * The measurement on `80319ccec` is what forces the split. In Playwright dev
 * the composer was mounted and enabled at 704 ms and the viewport stopped being
 * `inert` at 1 825 ms; the 1 121 ms in between was the shell's durable
 * `studio-ui-state` read (1 137 ms) and the sidebar's organizer read (236 ms),
 * neither of which decides anything about whether a keystroke is admissible.
 * Six keystrokes in that window went to `document.body`.
 *
 * Deliberately the SAME function as the cover's outcome rather than a second
 * rule beside it: one place decides, and the bound, the unfinished restore and
 * the unsettled session mean exactly what they already meant. What changes is
 * only which holds are counted.
 */
export function resolveCodevalancheStudioFirstSurfaceInteractive(
  readiness: CodevalancheStudioBootGateReadiness,
): boolean {
  const outcome = resolveCodevalancheStudioBootOutcome({
    sessionSettled: readiness.sessionSettled,
    pendingHolds: readiness.pendingEssentialHolds ?? readiness.pendingHolds,
    timedOut: readiness.timedOut,
    restoreStillRunning: readiness.restoreStillRunning,
  })
  if (outcome !== "reveal") return false
  // Once the bound has passed, access follows the cover: a revealed surface
  // that refuses keys is the defect this whole lot is about.
  if (readiness.timedOut) return true
  // Short of the bound, admission is asserted rather than inferred from a
  // holder being registered. The `account-restore` hold does represent it, and
  // stating it here means a boot that never reaches the holder — an older host,
  // a refused `getState` — cannot accidentally hand the composer to Guest.
  return isCodevalancheStudioIdentityAdmitted(readiness)
}

/**
 * HOW LONG THE BOOT MAY REFUSE A KEYSTROKE WITHOUT SAYING SO (W2-BOOT / A07).
 *
 * Astra's finding is that the window between the first paint and identity
 * admission — 2.7-6.7 s on the boots in the owner's log — refuses every
 * keystroke BY DESIGN and says nothing about it: the mark, and an `sr-only`
 * "Loading" that a sighted user never sees. A person who watches a window
 * appear and starts typing loses what they typed and is told nothing.
 *
 * The delay exists so a fast boot stays silent. Below it the cover is a
 * flicker and a line of text under it would be noise; above it the boot is
 * long enough that someone has started typing into it.
 */
export const CODEVALANCHE_STUDIO_BOOT_INPUT_STATUS_DELAY_MS = 900

/**
 * Whether the boot must state, in words, that the surface cannot take input yet.
 *
 * One rule for both places it is shown — under the mark while the cover is up,
 * and over the Studio in the window where the cover has lifted but the viewport
 * is still `inert` — so the two can never disagree about whether typing works.
 * `interactive` is the same authority the viewport's `inert` follows, so this
 * is true exactly when a keystroke would be dropped.
 */
export function shouldCodevalancheStudioAnnounceBootInputUnavailable(input: {
  readonly interactive: boolean
  readonly elapsedMs: number
}): boolean {
  if (input.interactive) return false
  return input.elapsedMs >= CODEVALANCHE_STUDIO_BOOT_INPUT_STATUS_DELAY_MS
}

/**
 * WHETHER A READ TAKEN ON BEHALF OF THE IDENTITY MAY BE ISSUED (W2-BOOT).
 *
 * `isCodevalancheStudioIdentityAdmitted` is the D7 law and stays exactly as it
 * was: nothing asks a remote question on behalf of a tenant that is still being
 * re-established. This is the FLOOR under it, and it exists because the law had
 * one failure mode that is strictly worse than the thing it prevents.
 *
 * On the 2026-09-13T21:50:50Z boot of the installed 0.2.7488 — and reproducibly
 * on this worktree's build (`scripts/mandat-20260913/w2-boot-timeline.mjs`) —
 * the shell's settling frame reached no listener, `restoreStillRunning` stayed
 * true for the life of the process, and the model catalog was therefore never
 * requested at all: no `selection.authorized`, no `studio.interactive`, and a
 * composer that could not be sent from. The holder is fixed
 * (`useCodevalancheStudioAccountRestoreHold`), and this makes the consequence
 * unreachable from any second cause of the same shape.
 *
 * The rule is a tautology, which is why it is safe: a surface that is ALREADY
 * TAKING INPUT has an admitted identity by construction. `interactive` is
 * computed from the same readiness and is false for every case the law exists
 * for — an unsettled session, an essential hold still outstanding, and a bound
 * that expired while the shell was still restoring, which reveals the
 * explanation rather than the Studio. So this never admits a read in a frame
 * where a keystroke would be refused, and it can never admit Guest's catalog
 * while the real tenant is still arriving.
 */
export function canCodevalancheStudioIssueIdentityScopedRead(input: {
  /** `isCodevalancheStudioIdentityAdmitted` for this boot. */
  readonly identityAdmitted: boolean
  /** `resolveCodevalancheStudioFirstSurfaceInteractive` for the same boot. */
  readonly interactive: boolean
}): boolean {
  return input.identityAdmitted || input.interactive
}

/**
 * The next phase, given the current one and the readiness.
 *
 * `revealed` is terminal on purpose. A surface that starts a second read after
 * the boot — expanding a project, switching a conversation — is an IN-APP
 * loading state and gets the skeletons it always had; re-covering the whole
 * window for it would turn every interaction into a relaunch.
 */
export function nextCodevalancheStudioBootGatePhase(input: {
  readonly phase: CodevalancheStudioBootGatePhase
  readonly ready: boolean
  readonly fadeElapsed: boolean
}): CodevalancheStudioBootGatePhase {
  if (input.phase === "covering") return input.ready ? "revealing" : "covering"
  if (input.phase === "revealing") return input.fadeElapsed ? "revealed" : "revealing"
  return "revealed"
}
