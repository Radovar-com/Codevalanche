/**
 * HOW OFTEN THE WELCOME SCREEN MAY RELOAD ITSELF.
 *
 * THE DEFECT (H95, owner's installed 0.2.7774, 22 Sep 09:27–09:29). After the
 * sidecar was restarted, the window landed on the sign-in page and the machine
 * behind it never stopped: `main.log` recorded "account restore state read by
 * renderer" three times every ~500 ms and `sidecar.log` an `auth.fail` on
 * `/api/codevalanche-desktop/settings` every ~500 ms, 109 of them in 55 s.
 *
 * It was not a poll. It was the DOCUMENT reloading: `LoginModal` reloads 400 ms
 * after it reads a `success` frame while no session exists, and the only guard
 * it had — a React ref — lives in the document being thrown away, so every
 * reload re-armed it. `success` is the shell's TERMINAL phase after a boot
 * restore and stays in its state for the life of the process, so the condition
 * was permanently true and the reload was scheduled again on every new document.
 *
 * WHY THE RELOAD EXISTS AND STAYS. The native sign-in installs the session
 * cookie in the shell, not in this document; the server-rendered tree above the
 * modal was built for whoever was signed in when the page was requested, so the
 * only way to show the workspace is to ask the server again. That is right the
 * first time and for the first few tries — a session that is being
 * re-established really does arrive a moment later. It is wrong forever.
 *
 * THE BOUND. The delay doubles from 400 ms and is capped at ten seconds, and a
 * streak gives up after [`CODEVALANCHE_ACCOUNT_RELOAD_ATTEMPTS`] reloads: at
 * that point the reader is looking at a screen that explains the expiry and
 * offers a sign-in, which is something they can act on, rather than a page that
 * flickers twice a second. The first tries stay fast, so the ordinary case —
 * the shell re-establishing the session after a sidecar restart — still lands in
 * well under a second.
 *
 * The streak has to outlive the document it bounds, so it is carried in
 * `sessionStorage`: it survives `location.reload()` and dies with the window,
 * which is exactly the lifetime of the loop. Every access is wrapped, because a
 * storage that throws (private mode, blocked site data) must cost the reader a
 * bound, never a screen.
 *
 * Kept DOM-free and in its own module so the node suite can drive it with a
 * fake clock and a fake storage, the way the rest of this folder is tested.
 */

/** The delay the first reload of a streak uses — the behaviour before this. */
export const CODEVALANCHE_ACCOUNT_RELOAD_FIRST_DELAY_MS = 400

/** The ceiling the doubling stops at. */
export const CODEVALANCHE_ACCOUNT_RELOAD_MAX_DELAY_MS = 10_000

/**
 * How many reloads one streak may spend before the screen is left alone.
 *
 * Six covers 400 + 800 + 1 600 + 3 200 + 6 400 + 10 000 ms of retrying — about
 * twenty-two seconds, which is longer than any session re-establishment the
 * shell has been measured doing (4.5–10.7 s on the owner's twelve boots) and
 * still short enough that a reader is not watching a page blink for a minute.
 */
export const CODEVALANCHE_ACCOUNT_RELOAD_ATTEMPTS = 6

/**
 * How long after a reload the next one still belongs to the SAME streak.
 *
 * Derived, not chosen, exactly like `CODEVALANCHE_SESSION_REAUTH_STREAK_WINDOW_MS`
 * in `codevalancheSessionStore.ts`: a reload is part of this streak for as long
 * as it could be the one this streak scheduled — the delay that was used plus
 * one whole session-read deadline for the new document to get its answer.
 * Anything later is a new situation and starts a new streak, so a user who
 * leaves the window open for an hour and comes back does not inherit a spent
 * budget.
 *
 * Restated here rather than imported: this module must stay free of the store's
 * browser wiring so a node test can load it on its own.
 */
export const CODEVALANCHE_ACCOUNT_RELOAD_SETTLE_ALLOWANCE_MS = 15_000

export const CODEVALANCHE_ACCOUNT_RELOAD_STREAK_KEY = "codevalanche-account-reload-streak"

export type CodevalancheAccountReloadStreak = {
  /** Reloads already spent in this streak. */
  readonly attempts: number
  /** When the last of them was scheduled. */
  readonly lastReloadAtMs: number
}

export type CodevalancheAccountReloadDecision =
  | { readonly reload: false; readonly reason: "attempts-exhausted" }
  | {
    readonly reload: true
    readonly delayMs: number
    readonly streak: CodevalancheAccountReloadStreak
  }

/** The delay the n-th reload of a streak waits. `n` is zero-based. */
function codevalancheAccountReloadDelayMs(attempts: number): number {
  const spent = Number.isFinite(attempts) && attempts > 0 ? Math.floor(attempts) : 0
  // `2 ** spent` overflows into Infinity long before it matters; `Math.min`
  // still answers the cap, so a corrupt stored count cannot produce a NaN delay.
  return Math.min(
    CODEVALANCHE_ACCOUNT_RELOAD_FIRST_DELAY_MS * 2 ** spent,
    CODEVALANCHE_ACCOUNT_RELOAD_MAX_DELAY_MS,
  )
}

/**
 * Whether this document may reload, and after how long.
 *
 * The caller has already decided that a reload is the right ACTION (a `success`
 * frame with no session on screen). This decides only how often that action may
 * be taken.
 */
export function decideCodevalancheAccountAuthReload(input: {
  readonly streak: CodevalancheAccountReloadStreak | null
  readonly nowMs: number
}): CodevalancheAccountReloadDecision {
  const current = currentStreak(input.streak, input.nowMs)
  if (current.attempts >= CODEVALANCHE_ACCOUNT_RELOAD_ATTEMPTS) {
    return { reload: false, reason: "attempts-exhausted" }
  }
  return {
    reload: true,
    delayMs: codevalancheAccountReloadDelayMs(current.attempts),
    streak: { attempts: current.attempts + 1, lastReloadAtMs: input.nowMs },
  }
}

/**
 * The streak this moment belongs to: the stored one while it is still current,
 * a fresh one otherwise.
 */
function currentStreak(
  stored: CodevalancheAccountReloadStreak | null,
  nowMs: number,
): CodevalancheAccountReloadStreak {
  const empty = { attempts: 0, lastReloadAtMs: nowMs }
  if (!stored) return empty
  const attempts = Number.isFinite(stored.attempts) && stored.attempts > 0
    ? Math.floor(stored.attempts)
    : 0
  if (attempts === 0) return empty
  const gapMs = nowMs - stored.lastReloadAtMs
  // A clock that went backwards describes a different moment, not a shorter
  // gap, so it ends the streak the same way a long gap does.
  if (!Number.isFinite(gapMs) || gapMs < 0) return empty
  const window = codevalancheAccountReloadDelayMs(attempts - 1)
    + CODEVALANCHE_ACCOUNT_RELOAD_SETTLE_ALLOWANCE_MS
  return gapMs > window ? empty : { attempts, lastReloadAtMs: stored.lastReloadAtMs }
}

type CodevalancheAccountReloadStorage = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
}

/** The stored streak, or `null` when there is none this build can read. */
export function readCodevalancheAccountReloadStreak(
  storage: CodevalancheAccountReloadStorage | null | undefined,
): CodevalancheAccountReloadStreak | null {
  try {
    const raw = storage?.getItem(CODEVALANCHE_ACCOUNT_RELOAD_STREAK_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<CodevalancheAccountReloadStreak> | null
    if (!parsed || typeof parsed !== "object") return null
    const attempts = Number(parsed.attempts)
    const lastReloadAtMs = Number(parsed.lastReloadAtMs)
    if (!Number.isFinite(attempts) || !Number.isFinite(lastReloadAtMs)) return null
    return { attempts, lastReloadAtMs }
  } catch {
    return null
  }
}

export function writeCodevalancheAccountReloadStreak(
  storage: CodevalancheAccountReloadStorage | null | undefined,
  streak: CodevalancheAccountReloadStreak,
): void {
  try {
    storage?.setItem(CODEVALANCHE_ACCOUNT_RELOAD_STREAK_KEY, JSON.stringify(streak))
  } catch {
    // A bound we could not write is a bound the next document will not have.
    // That is the behaviour this module replaces, not a worse one, and it must
    // never be the reason the welcome screen fails to render.
  }
}
