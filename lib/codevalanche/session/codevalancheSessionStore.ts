/**
 * THE ONE SESSION LIFECYCLE THE RENDERER READS.
 *
 * WHY THIS EXISTS (plan Lot 1, boxes 1 and 2). `useCodevalancheSession` was a
 * per-component machine: every call site allocated its own `useState`, its own
 * `requestGeneration`, its own refusal counter and its own native subscription.
 * A booted Studio mounts FIVE of them — `StudioLayoutChrome`, the sidebar
 * account menu, the Settings account card, `LoginModal`, the onboarding gate —
 * so one boot read `/api/codevalanche/auth/session` five times, classified the
 * five answers independently, and could hold five different opinions about
 * whether the identity on screen is still good. The two-strike rule was counted
 * five times in parallel, which means the "second consecutive refusal" that is
 * supposed to sign someone out could be the FIRST refusal a different instance
 * ever saw.
 *
 * THIS IS NOT A SECOND AUTH MANAGER, and the plan forbids one. Authority lives
 * where it already lived: the native machine in `authorities/account_auth.rs`
 * owns the session's own generations and transitions, the sidecar's
 * `resolveSession` decides whether a request is authorized, and this module
 * neither mints, renews nor validates a credential. It is the renderer-side
 * PROJECTION of those answers: one read in flight at a time, one classification,
 * one published snapshot, and selectors on top of it.
 *
 * Deliberately module-scope rather than a React context: the consumers do not
 * share a provider (the Settings dialog and the onboarding gate mount under
 * different trees), and a context would have needed one wrapper per tree —
 * five sources again, wearing a different hat.
 */

import { subscribeToCodevalancheWake } from "../../ui/codevalancheWakeSignal.ts"

import {
  classifyCodevalancheSessionClientReasons,
  type CodevalancheSessionVerificationOutcome,
} from "./sessionVerificationOutcome.ts"
import { codevalancheRoutePath } from "../../generated/contracts/workspace-routes/index.ts"

/** See the comment at the fetch: a session read that never settles must fail. */
export const CODEVALANCHE_SESSION_READ_DEADLINE_MS = 15_000

/**
 * How long an identity already on screen survives ONE refusal before the store
 * asks again, and how many consecutive refusals take it off screen.
 *
 * WHY NOT ONE (owner's logs). A 401 on this route does not only mean "signed
 * out". The desktop session is a signed cookie the shell holds, naming an entry
 * in the sidecar's memory; a sidecar that has just started, an access token
 * renewal landing between two reads, or one bad answer from the account service
 * all produce a 401 for a session that is about to be, or already has been,
 * re-established. On 2026-09-09 and 2026-09-10 the owner's sidecar answered
 * thousands of them in runs where the credential was never revoked. Taking the
 * user to the welcome screen on the first one is what "it logged me out again"
 * looks like from the inside.
 *
 * A real sign-out does not wait for this: the shell publishes `idle`/`error`,
 * and `announceSignOut` below makes the very next refusal authoritative.
 */
export const CODEVALANCHE_SESSION_REAUTH_RETRY_MS = 1_500
export const CODEVALANCHE_SESSION_REAUTH_ATTEMPTS = 2

/**
 * HOW LONG A REFUSAL STAYS PART OF A STREAK (plan P3, criterion 1).
 *
 * "Two CONSECUTIVE refusals" was counted with no clock at all, so the counter
 * survived a suspend: one 401 before the laptop closed and one on the first
 * read after it opened eight hours later were the second strike, and the second
 * strike signed the user out. Two refusals eight hours apart describe two
 * unrelated moments, and the second one lands on a machine whose network and
 * sidecar have not finished coming back — which is the worst possible instant
 * to treat as confirmation.
 *
 * The window is derived rather than chosen: a strike is still current for as
 * long as the NEXT read could legitimately be the re-ask this store scheduled —
 * one retry delay plus one whole read deadline. Anything later is a new
 * situation and starts a new streak.
 */
export const CODEVALANCHE_SESSION_REAUTH_STREAK_WINDOW_MS =
  CODEVALANCHE_SESSION_REAUTH_RETRY_MS + CODEVALANCHE_SESSION_READ_DEADLINE_MS

/**
 * OWNER, 8 NOV 2026 (1.1.35): "Reconnecting to your account" STAYED UP.
 *
 * A read that failed for a non-auth reason (the 15 s deadline while agents
 * were busy, a 5xx, a 503 the ingress gives when its state moved under a read)
 * left the identity `temporarily-unavailable`, and only the refusal path ever
 * scheduled another read. Nothing asked again until a focus or `online` event
 * happened to arrive, so the banner sat over a session that was fine.
 *
 * Now an unavailability asks again by itself, sooner first and then every
 * 30 s for as long as it lasts; the first read that confirms the identity
 * stops it. Only while somebody is subscribed: a store nobody reads keeps no
 * timer.
 */
const CODEVALANCHE_SESSION_UNAVAILABLE_RETRY_MS: readonly number[] = [2_000, 4_000, 8_000, 15_000, 30_000]

export function codevalancheSessionUnavailableRetryDelayMs(attempt: number): number {
  const steps = CODEVALANCHE_SESSION_UNAVAILABLE_RETRY_MS
  return steps[Math.min(Math.max(0, Math.trunc(attempt)), steps.length - 1)]!
}

import { MODES, isAccountState } from "../../generated/contracts/account-state-view.ts"
import type { SessionDisplay } from "../../generated/contracts/session-display.ts"

// The existing client narrows the identity fields supplied by different providers.
export type CodevalancheSession = SessionDisplay & {
  tenantId: string
  userId: string
  /** The account itself, when its session opens the projects already on this computer. */
  accountUserId?: string
  accountTenantId?: string
  displayName: string | null
  email: string | null
  avatarUrl: string | null
  authProvider: string
  identitySource: string
  /** Nobody else has used this computer. Absent when the shell cannot tell. */
  soleLocalIdentity?: boolean
  /** Guest has work here that this account's list does not show; `wasOpen` when the account used to open it. */
  guestProjects?: "apart" | "wasOpen"
}

/**
 * How the client classifies the last answer. `request` is kept for the callers
 * that already branch on it; the two classes the plan asked for are
 * `unavailable` (authority could not be established — transport, timeout, or a
 * server that said so) and `invalid-response` (an answer that is not a session
 * and not a refusal either).
 */
export type CodevalancheSessionClientErrorKind =
  | "authentication"
  | "authorization"
  | "unavailable"
  | "invalid-response"
  | "request"

/**
 * THE TRANSITION TABLE, as the renderer sees it.
 *
 * - `restoring` — nothing has settled yet, or the shell says it is
 *   re-establishing a stored session. No identity may be assumed, and Guest is
 *   NOT the default (plan box 4).
 * - `authenticated` — a session is published and the last read confirmed it.
 *   The only status under which `authorized` is true.
 * - `revalidating` — a session is published, the last read refused it once, and
 *   the store is asking again. The identity stays on screen; it is not proof of
 *   access (plan box 2b).
 * - `temporarily-unavailable` — a session is published but authority could not
 *   be established: a transport failure, the deadline, a 5xx, or a server that
 *   named the unavailability itself. Never a sign-out (plan box 4).
 * - `expired` — the server confirmed the session's own expiry.
 * - `revoked` — the server confirmed a revocation.
 * - `signed-out` — settled with no session and nothing pending.
 */
export type CodevalancheSessionStatus =
  | "restoring"
  | "authenticated"
  | "revalidating"
  | "temporarily-unavailable"
  | "expired"
  | "revoked"
  | "signed-out"

export type CodevalancheSessionSnapshot = {
  readonly session: CodevalancheSession | null
  readonly status: CodevalancheSessionStatus
  /**
   * Whether the published identity is backed by an answer that CONFIRMED it.
   * `revalidating` and `temporarily-unavailable` keep the identity and set this
   * to false: the UI may go on naming the account, and must not treat that as
   * permitted access.
   */
  readonly authorized: boolean
  readonly isLoading: boolean
  readonly error: string | null
  readonly errorKind: CodevalancheSessionClientErrorKind | null
  /**
   * Bumped on every COMMITTED identity change, including a return to an
   * identity that was on screen before. A→B→A therefore yields three distinct
   * generations, so a response from the first A cannot publish into the new A
   * (plan box 5). Never bumped by a refused or failed read.
   */
  readonly sessionGeneration: number
}

const INITIAL_SNAPSHOT: CodevalancheSessionSnapshot = {
  session: null,
  status: "restoring",
  authorized: false,
  isLoading: true,
  error: null,
  errorKind: null,
  sessionGeneration: 0,
}

const PROFILE_TEXT_FIELDS = ["accountUserId", "accountTenantId", "displayName", "email", "avatarUrl",
  "authProvider", "identitySource", "identityAdapter", "sourceVersion"] as const satisfies readonly (keyof CodevalancheSession)[]

/** A profile field that is not text is shown as missing; the signed-in identity stays. */
function withReadableProfile(session: object): object {
  const damaged = Object.entries(session).filter(([field, value]) =>
    PROFILE_TEXT_FIELDS.some((name) => name === field) && value != null && typeof value !== "string")
  return damaged.length === 0 ? session : { ...session, ...Object.fromEntries(damaged.map(([field]) => [field, null])) }
}

export function parseCodevalancheSessionClientResponse(
  status: number,
  payload: unknown,
): {
  session: CodevalancheSession | null
  error: string | null
  kind: CodevalancheSessionClientErrorKind | null
  outcome: CodevalancheSessionVerificationOutcome | null
  /**
   * Whether the SERVER named this outcome, or the client inferred it from a
   * bare status code (plan P3, criterion 1).
   *
   * The distinction was missing and the omission was load-bearing. `outcome`
   * below falls back to `revocation-confirmed` for any 401 whose body names
   * nothing — and the answer the shell's proxy gives while the sidecar is still
   * coming up is exactly a 401 with no body, which on a wake is the likeliest
   * answer there is. A caller that must not confuse "your account was revoked"
   * with "nobody answered" cannot tell them apart from `outcome` alone, so it
   * reads this.
   */
  named: boolean
} {
  const record = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as { ok?: unknown; session?: unknown; error?: unknown; reasons?: unknown }
    : null
  const session = record?.session
  if (status >= 200 && status < 300 && record?.ok === true
    && session && typeof session === "object" && !Array.isArray(session)
    && "tenantId" in session && typeof session.tenantId === "string" && session.tenantId.trim()
    && "userId" in session && typeof session.userId === "string" && session.userId.trim()) {
    return { session: withReadableProfile(session) as CodevalancheSession, error: null, kind: null, outcome: "valid", named: true }
  }
  const reasons = Array.isArray(record?.reasons)
    ? record.reasons.filter((reason): reason is string => typeof reason === "string")
    : []
  // A 2xx that is not a session is neither a refusal nor a transport failure:
  // it is an answer this client cannot read. Before this it was silently filed
  // under `request`, which is the same bucket as a dead connection.
  if (status >= 200 && status < 300) {
    return {
      session: null,
      error: typeof record?.error === "string" && record.error.trim()
        ? record.error
        : "Codevalanche could not read the current session answer.",
      kind: "invalid-response",
      outcome: "invalid-response",
      named: false,
    }
  }
  // THE SERVER NAMES THE ANSWER, AND THE NAME IS READ FROM THE SERVER'S OWN
  // TABLE (review finding 2).
  //
  // This used to match two string literals for an expiry —
  // `identity-session-expired` and `account-session-expired` — while
  // `sessionVerificationOutcome.ts` publishes `central-account-session-expired`
  // and nothing has ever emitted the second literal. So a confirmed expiry fell
  // through to the `else` and was published as `revocation-confirmed`, which the
  // store turns into `revoked`: "your account was revoked" for a session that
  // ran out, with the wrong remedy on screen.
  //
  // The classification now comes from `CODEVALANCHE_SESSION_CLIENT_REASON_OUTCOMES`,
  // which is DERIVED from the route's own reason table, so the two ends cannot
  // drift again. The status remains the fallback for a body that names nothing —
  // and the reason wins over the status, because the proxy in the packaged shell
  // rewrites statuses on some paths and never rewrites the body.
  const namedOutcome = classifyCodevalancheSessionClientReasons(reasons)
  const kind: CodevalancheSessionClientErrorKind = namedOutcome === "unavailable"
    ? "unavailable"
    : namedOutcome === "invalid-response"
      ? "invalid-response"
      : namedOutcome !== null
        ? (status === 403 ? "authorization" : "authentication")
        : status === 503 || status === 504 || status === 502
          ? "unavailable"
          : status === 401
            ? "authentication"
            : status === 403
              ? "authorization"
              : status >= 500
                ? "unavailable"
                : "request"
  const outcome: CodevalancheSessionVerificationOutcome | null = namedOutcome
    ?? (kind === "unavailable"
      ? "unavailable"
      : kind === "authentication"
        ? "revocation-confirmed"
        : null)
  const fallback = kind === "authentication"
    ? "Codevalanche authentication is required. Reopen Codevalanche to restore the local session."
    : kind === "authorization"
      ? "Codevalanche does not have permission for this request."
      : kind === "unavailable"
        ? "Codevalanche could not reach the account service to confirm this session."
        : "Codevalanche could not load the current session."
  return {
    session: null,
    error: typeof record?.error === "string" && record.error.trim() ? record.error : fallback,
    kind,
    outcome,
    named: namedOutcome !== null,
  }
}

type Listener = () => void

type StoreState = {
  snapshot: CodevalancheSessionSnapshot
  listeners: Set<Listener>
  scopeListeners: Set<Listener>
  pending: AbortController | null
  /** Survives a superseding read or a failed reconnect until a session lands. */
  reconnectPending: boolean
  /** Monotonic per READ; only the newest read may publish. */
  readGeneration: number
  /** Consecutive 401/403 reads behind an identity that is still on screen. */
  authRefusals: number
  /** When the streak above was last added to; see the window constant. */
  authRefusalAtMs: number
  /** The shell has said the identity is going away; the next refusal is truth. */
  signOutAnnounced: boolean
  reauthTimer: ReturnType<typeof setTimeout> | null
  /** Consecutive unavailable reads behind an identity on screen (see the retry constants). */
  unavailableRetries: number
  /** Set while `restoring` is the shell's own published phase. */
  shellRestoring: boolean
  detach: (() => void) | null
}

type StoreGlobal = typeof globalThis & {
  __codevalancheSessionStore?: StoreState | undefined
}

function state(): StoreState {
  const host = globalThis as StoreGlobal
  return host.__codevalancheSessionStore ??= {
    snapshot: INITIAL_SNAPSHOT,
    listeners: new Set(),
    scopeListeners: new Set(),
    pending: null,
    reconnectPending: false,
    readGeneration: 0,
    authRefusals: 0,
    authRefusalAtMs: Number.NEGATIVE_INFINITY,
    signOutAnnounced: false,
    reauthTimer: null,
    unavailableRetries: 0,
    shellRestoring: false,
    detach: null,
  }
}

function isSameIdentity(
  left: CodevalancheSession | null,
  right: CodevalancheSession | null,
): boolean {
  if (left === null || right === null) return left === right
  return left.tenantId === right.tenantId && left.userId === right.userId && left.accountUserId === right.accountUserId
}

function publish(next: Partial<CodevalancheSessionSnapshot>): void {
  const store = state()
  const merged: CodevalancheSessionSnapshot = { ...store.snapshot, ...next }
  const scopeChanged = merged.sessionGeneration !== store.snapshot.sessionGeneration || merged.authorized !== store.snapshot.authorized
  if (
    merged.session === store.snapshot.session
    && merged.status === store.snapshot.status
    && merged.authorized === store.snapshot.authorized
    && merged.isLoading === store.snapshot.isLoading
    && merged.error === store.snapshot.error
    && merged.errorKind === store.snapshot.errorKind
    && merged.sessionGeneration === store.snapshot.sessionGeneration
  ) return
  store.snapshot = merged
  for (const listener of [...store.listeners]) listener()
  if (scopeChanged) for (const listener of [...store.scopeListeners]) listener()
}

/**
 * Commits a read that ANSWERED with an identity (or with "no identity"). This
 * is the only path that moves `sessionGeneration`, and it moves on every
 * change — including A→B→A, whose third leg must not be mistaken for the first
 * (plan box 5).
 */
function commitSession(session: CodevalancheSession | null): void {
  const store = state()
  const changed = !isSameIdentity(store.snapshot.session, session)
  publish({
    session,
    status: session ? "authenticated" : "signed-out",
    authorized: session !== null,
    error: null,
    errorKind: null,
    ...(changed ? { sessionGeneration: store.snapshot.sessionGeneration + 1 } : {}),
  })
}

/** The status a failed read leaves behind, given what is already on screen. */
function statusForFailedRead(
  kind: CodevalancheSessionClientErrorKind | null,
  outcome: CodevalancheSessionVerificationOutcome | null,
  hasSession: boolean,
): CodevalancheSessionStatus {
  // An answer nobody could read is not proof that nobody is signed in, so a
  // first read that came back unreadable resolves the same way a read that never
  // answered does: an unavailability, not a confirmed absence.
  if (!hasSession) {
    return kind === "unavailable" || kind === "invalid-response" ? "temporarily-unavailable" : "signed-out"
  }
  if (kind === "unavailable" || kind === "invalid-response" || kind === "request") {
    return "temporarily-unavailable"
  }
  if (outcome === "expiry-confirmed") return "expired"
  return "revalidating"
}

function clearReauthTimer(): void {
  const store = state()
  if (store.reauthTimer) {
    clearTimeout(store.reauthTimer)
    store.reauthTimer = null
  }
}

/** After a read left an identity on screen unconfirmed: ask again, backing off. */
function scheduleUnavailableRetry(): void {
  const store = state()
  if (store.listeners.size === 0 || !store.snapshot.session || store.snapshot.status !== "temporarily-unavailable") return
  clearReauthTimer()
  const delay = codevalancheSessionUnavailableRetryDelayMs(store.unavailableRetries)
  store.unavailableRetries += 1
  store.reauthTimer = setTimeout(() => {
    store.reauthTimer = null
    void refreshCodevalancheSession()
  }, delay)
}

export async function refreshCodevalancheSession(
  options: {
    /**
     * A caller's own cancellation, LINKED to the read's existing controller
     * rather than replacing it (owner review of plan P3).
     *
     * The wake signal hands every task it admits an `AbortSignal` and expects
     * the operation itself to stop when that signal fires — a slot released
     * while its request is still in flight is a ceiling on starts, not on
     * concurrency. This store already owns the controller the fetch uses and its
     * own 15 s deadline, so the external signal is chained onto that one
     * controller; a second controller for the same request would leave two
     * opinions about whether the read is still wanted.
     */
    readonly signal?: AbortSignal
  } = {},
): Promise<void> {
  const store = state()
  clearReauthTimer()
  const generation = ++store.readGeneration
  store.pending?.abort()
  const controller = new AbortController()
  store.pending = controller
  const timeout = setTimeout(
    () => controller.abort(new DOMException("Session request timed out", "TimeoutError")),
    CODEVALANCHE_SESSION_READ_DEADLINE_MS,
  )
  const abortFromCaller = () => controller.abort(options.signal?.reason)
  if (options.signal) {
    if (options.signal.aborted) abortFromCaller()
    else options.signal.addEventListener("abort", abortFromCaller, { once: true })
  }
  const isCurrent = () => generation === store.readGeneration
  // A re-read behind an identity that is already on screen revalidates in the
  // background. Flipping `isLoading` here made the sidebar profile and the
  // Settings account card drop to a loading state on every window focus and
  // every native state frame, which read as a profile that took seconds to
  // "update" after sign-in (owner, 0.2.7049).
  if (!store.snapshot.session) publish({ isLoading: true })
  publish({ error: null })
  try {
    // Everything in Settings waits behind this read. A connection that dies
    // under the shell's proxy without settling the promise must not leave the
    // whole dialog loading forever; a deadline turns it into an unavailability
    // the caller can retry.
    const res = await fetch(codevalancheRoutePath("/api/codevalanche/auth/session"), {
      cache: "no-store",
      credentials: "same-origin",
      signal: controller.signal,
      ...(store.reconnectPending ? { headers: { "x-codevalanche-demand": "reconnect" } } : {}),
    })
    const data = await res.json().catch(() => null)
    if (!isCurrent()) return
    const parsed = parseCodevalancheSessionClientResponse(res.status, data)
    if (parsed.session !== null) {
      store.reconnectPending = false
      store.authRefusals = 0
      store.authRefusalAtMs = Number.NEGATIVE_INFINITY
      store.signOutAnnounced = false
      store.unavailableRetries = 0
      commitSession(parsed.session)
      return
    }
    // A READ THAT FAILED FOR A NON-AUTH REASON KEEPS THE IDENTITY ON SCREEN.
    // Only the server saying "no session" (401) or "not allowed" (403) may take
    // a signed-in user back to the welcome screen. A 5xx, a proxy hiccup, a
    // body that did not parse, or a NAMED unavailability is a failed READ, not
    // a sign-out: the owner saw the login modal (spinning "Completing sign-in…",
    // because the native phase was still `success`) in the middle of a run, on a
    // focus re-read that failed while the sidecar was busy streaming (0.2.7187).
    const refused = parsed.kind === "authentication" || parsed.kind === "authorization"
    if (!refused) {
      publish({
        error: parsed.error,
        errorKind: parsed.kind,
        status: statusForFailedRead(parsed.kind, parsed.outcome, store.snapshot.session !== null),
        authorized: false,
      })
      scheduleUnavailableRetry()
      return
    }
    // A REFUSAL IS CONFIRMED BEFORE IT SIGNS ANYONE OUT. See the constants
    // above: a single 401 on this route routinely describes a session that is
    // being re-established rather than one that is gone. The identity stays and
    // the store asks again; only the second consecutive refusal — or the first
    // one after the shell has announced a sign-out — takes it away.
    if (store.snapshot.session && !store.signOutAnnounced) {
      // A STREAK IS A STREAK ONLY WHILE IT IS RECENT (plan P3, criterion 1).
      // The counter had no clock, so it survived a suspend: a 401 before the
      // laptop closed and a 401 on the first read after it opened were "two
      // consecutive refusals" and signed the user out on a machine whose
      // network had not come back yet. A refusal older than the window is the
      // end of a different story.
      const refusedAtMs = Date.now()
      const gapMs = refusedAtMs - store.authRefusalAtMs
      if (gapMs < 0 || gapMs > CODEVALANCHE_SESSION_REAUTH_STREAK_WINDOW_MS) store.authRefusals = 0
      store.authRefusals += 1
      store.authRefusalAtMs = refusedAtMs
      if (store.authRefusals < CODEVALANCHE_SESSION_REAUTH_ATTEMPTS) {
        publish({
          error: parsed.error,
          errorKind: parsed.kind,
          status: statusForFailedRead(parsed.kind, parsed.outcome, true),
          authorized: false,
        })
        clearReauthTimer()
        store.reauthTimer = setTimeout(() => {
          store.reauthTimer = null
          void refreshCodevalancheSession()
        }, CODEVALANCHE_SESSION_REAUTH_RETRY_MS)
        return
      }
    }
    // A REFUSAL NOBODY EXPLAINED IS NOT A REVOCATION (plan P3, criterion 1).
    //
    // `sessionVerificationOutcome.ts:24-28` states the law for the server: a
    // transport exception is never a revocation, and an answer the classifier
    // does not recognise must fail towards "we could not establish authority".
    // The client broke that law in one place — `parseCodevalancheSessionClientResponse`
    // derives `revocation-confirmed` from the bare STATUS when the body names
    // nothing — and a bare 401 is precisely what the shell's proxy answers
    // while the sidecar is still coming up, which on a wake is the most likely
    // answer of all.
    //
    // So an unnamed refusal refuses ACCESS without claiming the credential is
    // dead: `authorized` stays false and the identity stays named, which is the
    // `temporarily-unavailable` state the plan's Lot 1 box 2b asks for. A real
    // sign-out does not depend on this path: the shell publishes `idle`/`error`
    // and `announceCodevalancheSessionSignOut` makes the very next refusal
    // authoritative, and a refusal the server DID name still signs the user out
    // here on the second strike.
    if (!parsed.named && !store.signOutAnnounced && store.snapshot.session) {
      publish({
        error: parsed.error,
        errorKind: parsed.kind,
        status: "temporarily-unavailable",
        authorized: false,
      })
      scheduleUnavailableRetry()
      return
    }
    store.signOutAnnounced = false
    store.authRefusals = 0
    store.authRefusalAtMs = Number.NEGATIVE_INFINITY
    const changed = store.snapshot.session !== null
    publish({
      session: null,
      status: parsed.outcome === "expiry-confirmed" ? "expired" : "revoked",
      authorized: false,
      error: parsed.error,
      errorKind: parsed.kind,
      ...(changed ? { sessionGeneration: store.snapshot.sessionGeneration + 1 } : {}),
    })
  } catch (err) {
    if (!isCurrent()) return
    // Same rule as above: a request that threw (network, abort on the deadline)
    // is not a sign-out. An identity already on screen stays; a first read that
    // never answered still resolves to no session, as an unavailability rather
    // than as a confirmed absence.
    publish({
      error: err instanceof Error ? err.message : "Failed to fetch session",
      errorKind: "unavailable",
      status: statusForFailedRead("unavailable", "unavailable", store.snapshot.session !== null),
      authorized: false,
      ...(store.snapshot.session ? {} : { session: null }),
    })
    scheduleUnavailableRetry()
  } finally {
    clearTimeout(timeout)
    // The caller's signal outlives this read (the wake keeps it for the slot's
    // whole deadline), so the link is dropped here rather than left holding a
    // reference to a controller nobody will use again.
    options.signal?.removeEventListener("abort", abortFromCaller)
    if (isCurrent()) {
      store.pending = null
      publish({ isLoading: false })
    }
  }
}

/**
 * The shell has said the identity is going away — a sign-out, or a restore that
 * gave up with nothing established.
 *
 * BOX 6: THIS IS WHERE LOGOUT STOPS PUBLICATION. The read generation is bumped
 * before anything else, so a response already in flight for the old authority
 * can no longer publish; the pending read is aborted; and the refusal tolerance
 * is spent, so the very next refusal is authoritative and signing out stays
 * instant.
 *
 * AND THE COMMITTED GENERATION MOVES WITH IT, SYNCHRONOUSLY (review finding 1).
 * `readGeneration` only decides which SESSION READ may publish. Every other
 * surface keys its own in-flight work on the COMMITTED `sessionGeneration` — the
 * adoption provider's visit epoch, `mayCodevalancheSessionBoundRequestPublish` —
 * and bumping only the read counter left all of that work believing it still had
 * publication authority for an identity the shell had just said was going away.
 * The window lasted until the next read settled, which can take the whole
 * `CODEVALANCHE_SESSION_READ_DEADLINE_MS`; and when that read came back with the
 * SAME identity (a native `idle` frame crossing a re-read the sidecar still
 * answers) `commitSession` saw no change, bumped nothing, and the operation
 * started before the announcement stayed publishable indefinitely.
 *
 * So the announcement publishes a new generation before it returns. `publish`
 * notifies listeners synchronously, so every consumer — reading the store
 * directly or through `useSyncExternalStore` — sees the new value before any
 * later result can be published against the old one.
 *
 * Repeating an announcement with no committed read in between changes nothing:
 * `signOutAnnounced` is cleared only by a read that COMMITS a session or by a
 * refusal that becomes authoritative, so a host emitting several `idle`/`error`
 * frames in a row neither churns generations nor cancels work that started
 * after the first frame.
 */
export function announceCodevalancheSessionSignOut(): void {
  const store = state()
  store.readGeneration += 1
  store.pending?.abort()
  store.pending = null
  clearReauthTimer()
  const alreadyAnnounced = store.signOutAnnounced
  store.signOutAnnounced = true
  store.unavailableRetries = 0
  store.authRefusals = CODEVALANCHE_SESSION_REAUTH_ATTEMPTS
  if (!alreadyAnnounced) publish({ sessionGeneration: store.snapshot.sessionGeneration + 1, authorized: false })
}

/** The shell says it is re-establishing a stored session: `restoring` holds. */
function applyShellRestoring(restoring: boolean): void {
  const store = state()
  store.shellRestoring = restoring
  if (restoring && !store.snapshot.session) {
    publish({ status: "restoring", authorized: false, isLoading: true })
  }
}

const interactiveModes: ReadonlySet<string | null | undefined> = new Set(MODES)

function attach(): void {
  const store = state()
  if (store.detach || typeof window === "undefined") return
  // RETURNS the read's promise, and the wake listener below returns it on.
  // A listener that discards it tells the wake signal the work is already over,
  // which retires the slot's signal the instant it is handed out — the same
  // defect the owner's review found one level up, where a discarded promise
  // meant a discarded cancellation.
  const refresh = (info?: { readonly signal?: AbortSignal }): Promise<void> =>
    refreshCodevalancheSession(info?.signal ? { signal: info.signal } : {})
  const host = window as Window & { codevalancheDesktop?: { accountAuth?: {
    onState?: (callback: (state: unknown) => void) => (() => void)
  } } }
  let unsubscribe: (() => void) | undefined
  try {
    unsubscribe = host.codevalancheDesktop?.accountAuth?.onState?.((state) => {
      const frame = isAccountState(state) ? state : null
      // Cancel keeps its interactive mode; logout still publishes idle/null.
      // Both recheck the session, but only logout consumes refusal tolerance.
      const cancelledLogin = frame?.phase === "idle"
        && interactiveModes.has(frame.mode)
      if (frame?.phase === "restoring") applyShellRestoring(true)
      if (frame?.phase === "idle" || frame?.phase === "error") {
        applyShellRestoring(false)
        // A failed interactive login does not prove the previous session ended.
        const interactiveFailure = frame.phase === "error"
          && interactiveModes.has(frame.mode)
        if (!interactiveFailure && !cancelledLogin) announceCodevalancheSessionSignOut()
      }
      if (frame?.phase === "success") applyShellRestoring(false)
      if (frame?.phase === "success" || frame?.phase === "idle" || frame?.phase === "error") void refresh()
    })
  } catch {
    // The wake signal still recovers when an older host cannot subscribe.
    unsubscribe = undefined
  }
  // THE WAKE, NOT THE EVENT (plan P3, criterion 1).
  //
  // This was `window.addEventListener("focus", refresh)`, which made the store
  // deaf to two thirds of a resume. `online` in particular: a network that
  // dropped and came back while the window KEPT focus produced no focus event,
  // and the store schedules a retry only on the refusal path — never for an
  // unavailability — so the session sat `temporarily-unavailable` with zero
  // further reads until the user happened to alt-tab. Measured at `c0cb79e0e`:
  // the network returned, `online` fired, and the store made 0 reads
  // (`_build/plan-20260912/p3/measure-session-wake.json`).
  //
  // `codevalancheWakeSignal.ts` coalesces the whole burst a resume delivers
  // into one wake, so hearing three events costs one read rather than three;
  // and the session read is registered as `session` priority because every
  // other recovery depends on knowing who is signed in, so it is never queued
  // behind an optional probe.
  // The signal the wake hands this listener is chained onto the read's own
  // controller inside `refreshCodevalancheSession`, so a read this wake started
  // is cancellable by the wake as well as by its own deadline.
  let disconnected = host.navigator?.onLine === false
  const offline = () => { disconnected = true }
  const reconnect = () => {
    disconnected = false
    store.reconnectPending = true
  }
  const unsubscribeWake = subscribeToCodevalancheWake(info => {
    if (info.reason === "online" || (disconnected && host.navigator?.onLine !== false)) reconnect()
    return refresh(info)
  }, { priority: "session" })
  // Focus can win the shared wake while the adapter is still down. The
  // next online event then falls inside the wake's coalescing interval.
  // Run after the shared listener, only if it missed a real transition.
  const online = () => {
    if (!disconnected) return
    reconnect()
    void refresh()
  }
  host.addEventListener("offline", offline)
  host.addEventListener("online", online)
  store.detach = () => {
    host.removeEventListener("offline", offline)
    host.removeEventListener("online", online)
    unsubscribeWake()
    unsubscribe?.()
  }
  void refresh()
}

/**
 * Subscribes a consumer. The FIRST subscriber attaches the focus and native
 * listeners and starts the first read; the LAST one to leave detaches them and
 * aborts what is in flight.
 *
 * BOX 5, SECOND HALF: an abandoned render does not cancel the read the surface
 * still on screen is waiting for. Unsubscribing one of several consumers now
 * touches nothing — before this, each instance aborted ITS OWN read on unmount,
 * which was the same read for everyone only because there were five of them.
 */
export function subscribeToCodevalancheSession(listener: Listener): () => void {
  const store = state()
  store.listeners.add(listener)
  if (store.listeners.size === 1) attach()
  return () => {
    store.listeners.delete(listener)
    if (store.listeners.size > 0) return
    store.detach?.()
    store.detach = null
    clearReauthTimer()
    store.pending?.abort()
    store.pending = null
    store.readGeneration += 1
  }
}

/** Observes the committed authority of existing reads without starting the session transport. */
export function subscribeToCodevalancheSessionScope(listener: Listener): () => void {
  const listeners = state().scopeListeners
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getCodevalancheSessionSnapshot(): CodevalancheSessionSnapshot {
  return state().snapshot
}

/**
 * A REQUEST BOUND TO THE SESSION THAT WAS COMMITTED WHEN IT STARTED (box 5).
 *
 * The plan's requirement is that a response may only publish into the session
 * that asked for it: at A→B→A, the first A's answer must not land in the new A,
 * even though the two name the same identity. Every surface that got this right
 * did so with its OWN epoch counter — the adoption provider, the mobile bridge
 * section, the workspace browser navigation — which is five answers to one
 * question, each of which can disagree about when the identity actually changed.
 *
 * This is the shared one. `begin` captures the committed generation; the
 * response asks whether it may still publish. Nothing here aborts anything: an
 * ABANDONED render must not cancel a request the surface still on screen is
 * waiting for, so the guard refuses to PUBLISH rather than refusing to finish.
 */
export type CodevalancheSessionBoundRequest = {
  readonly generation: number
}

export function beginCodevalancheSessionBoundRequest(): CodevalancheSessionBoundRequest {
  return { generation: state().snapshot.sessionGeneration }
}

export function mayCodevalancheSessionBoundRequestPublish(
  request: CodevalancheSessionBoundRequest,
): boolean {
  return request.generation === state().snapshot.sessionGeneration
}

/** SSR has no session read; every consumer renders the `restoring` frame. */
export function getCodevalancheSessionServerSnapshot(): CodevalancheSessionSnapshot {
  return INITIAL_SNAPSHOT
}

/** Tests and the dev harness only: forget every listener and published frame. */
export function resetCodevalancheSessionStoreForTesting(): void {
  const host = globalThis as StoreGlobal
  const store = host.__codevalancheSessionStore
  if (store) {
    store.detach?.()
    store.pending?.abort()
    if (store.reauthTimer) clearTimeout(store.reauthTimer)
  }
  host.__codevalancheSessionStore = undefined
}
