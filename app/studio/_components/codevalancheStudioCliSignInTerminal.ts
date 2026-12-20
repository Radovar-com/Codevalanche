/**
 * Settings ▸ Installed CLIs ▸ "Sign in" for Gemini and Kimi, in the terminal at
 * the bottom of the window (lot C, C3; QA night item Q21).
 *
 * The sign-in used to run the CLI detached, which opened a separate console
 * window. Now Settings asks for a terminal session instead:
 *
 *   1. Settings gets the command from the sign-in route. The route builds it
 *      from the fixed, qualified sign-in plan (the sidecar's Node, the verified
 *      package bin, a fixed argument list); the request can only name the CLI.
 *   2. The Studio shell, which registers itself here while a project is open
 *      and the desktop terminal bridge exists, closes Settings and opens the
 *      bottom terminal.
 *   3. The bottom terminal takes the request once and opens a NEW PowerShell
 *      session through the usual host plan (no approval prompt since the owner
 *      decision of 7 Oct 2026), then types the command into it. Nothing here
 *      widens what the host runs: the session is an ordinary interactive
 *      shell the person asked for from Settings, and typing into it is what
 *      the terminal already does for them.
 *   4. When that session ends, or the window gets focus back while a sign-in is
 *      out, the provider runtime is re-read, so the Settings row (and anything
 *      else that shows sign-in state) checks again.
 *
 * With no registered shell (no project open, no terminal bridge) the request
 * is refused, and Settings keeps the old separate-window sign-in.
 *
 * Module-level on purpose, like `codevalancheStudioBrowserOpenRequest.ts`: the
 * Settings dialog, the shell and the terminal are separate React trees that
 * share nothing else. It holds no command beyond the one pending request.
 */

import { publishCodevalancheDesktopProviderRuntimeChanged } from "../settings/_components/codevalancheDesktopProviderRuntimeEvents.ts"

export type CodevalancheStudioCliSignInCliId = "gemini" | "kimi"

export type CodevalancheStudioCliSignInTerminalRequest = {
  readonly id: number
  readonly cliId: CodevalancheStudioCliSignInCliId
  /** The PowerShell line the sign-in route built from the fixed plan. */
  readonly command: string
  readonly requestedAt: number
  /** Starts the old separate-window sign-in when the terminal cannot open. */
  readonly fallback: (() => void) | null
}

/** A request nobody took within this long is stale and is dropped. */
export const CODEVALANCHE_STUDIO_CLI_SIGN_IN_REQUEST_TTL_MS = 60_000
/** How long focus keeps re-checking after a sign-in started, at most. */
export const CODEVALANCHE_STUDIO_CLI_SIGN_IN_FOCUS_WATCH_MS = 15 * 60_000
/** Focus can fire in bursts; one re-check per this interval is enough. */
export const CODEVALANCHE_STUDIO_CLI_SIGN_IN_FOCUS_THROTTLE_MS = 5_000

let host: (() => void) | null = null
let pending: CodevalancheStudioCliSignInTerminalRequest | null = null
let nextRequestId = 1
const requestListeners = new Set<() => void>()
/** When a sign-in last started, re-checked or ended; see `hasRecent…`. */
let lastSignInActivityAt = Number.NEGATIVE_INFINITY

/**
 * Called by the Studio shell while it can show the terminal. `open` closes
 * Settings and opens the side panel on the terminal; it never receives the command.
 */
export function registerCodevalancheStudioCliSignInTerminalHost(open: () => void): () => void {
  host = open
  return () => {
    if (host === open) host = null
  }
}

export function isCodevalancheStudioCliSignInTerminalAvailable(): boolean {
  return host !== null
}

/**
 * Asks for the sign-in to run in the bottom terminal. `false` means there is no
 * terminal to run it in, and the caller keeps its own fallback.
 */
export function requestCodevalancheStudioCliSignInTerminal(
  input: {
    readonly cliId: CodevalancheStudioCliSignInCliId
    readonly command: string
    readonly fallback?: () => void
  },
  now: number = Date.now(),
): boolean {
  const open = host
  if (!open || !input.command.trim()) return false
  pending = {
    id: nextRequestId++,
    cliId: input.cliId,
    command: input.command,
    requestedAt: now,
    fallback: input.fallback ?? null,
  }
  open()
  for (const listener of [...requestListeners]) listener()
  return true
}

/** The pending request, taken exactly once. */
export function takeCodevalancheStudioCliSignInTerminalRequest(
  now: number = Date.now(),
): CodevalancheStudioCliSignInTerminalRequest | null {
  const request = pending
  pending = null
  if (!request || now - request.requestedAt > CODEVALANCHE_STUDIO_CLI_SIGN_IN_REQUEST_TTL_MS) return null
  return request
}

export function subscribeCodevalancheStudioCliSignInTerminalRequests(listener: () => void): () => void {
  requestListeners.add(listener)
  return () => { requestListeners.delete(listener) }
}

/**
 * The terminal could not take the sign-in: whatever the reason (the terminal
 * component missing, a failed start), it falls back to the separate window,
 * which is where this sign-in ran before. There used to be one exception — a
 * person who declined the host's "Start a terminal?" prompt had said no, so
 * nothing else was started — and that prompt was removed by owner decision on
 * 7 Oct 2026, so no start is a person's "no" any more.
 */
export function reportCodevalancheStudioCliSignInTerminalFailure(
  request: CodevalancheStudioCliSignInTerminalRequest,
): "fell_back" | "no_fallback" {
  if (!request.fallback) return "no_fallback"
  request.fallback()
  return "fell_back"
}

/**
 * Re-checks sign-in state while a sign-in is out: on every focus of the window
 * (throttled) until `end()`, and once more at `end()`. The terminal path ends
 * the watch when its session ends; the separate-window path has no such signal
 * and relies on focus alone, bounded by `CODEVALANCHE_STUDIO_CLI_SIGN_IN_FOCUS_WATCH_MS`.
 */
export function watchCodevalancheStudioCliSignIn(options: {
  readonly target?: EventTarget
  readonly publish?: () => void
  readonly now?: () => number
  readonly watchMs?: number
} = {}): { end(): void } {
  const target = options.target ?? (typeof window === "undefined" ? null : window)
  const now = options.now ?? Date.now
  const notify = options.publish ?? (() => publishCodevalancheDesktopProviderRuntimeChanged())
  const publish = () => {
    lastSignInActivityAt = now()
    notify()
  }
  lastSignInActivityAt = now()
  let lastPublishedAt = Number.NEGATIVE_INFINITY
  let ended = false
  const onFocus = () => {
    if (ended) return
    const at = now()
    if (at - lastPublishedAt < CODEVALANCHE_STUDIO_CLI_SIGN_IN_FOCUS_THROTTLE_MS) return
    lastPublishedAt = at
    publish()
  }
  target?.addEventListener("focus", onFocus)
  const stop = () => {
    if (ended) return
    ended = true
    target?.removeEventListener("focus", onFocus)
    clearTimeout(expiry)
  }
  const expiry = setTimeout(stop, options.watchMs ?? CODEVALANCHE_STUDIO_CLI_SIGN_IN_FOCUS_WATCH_MS)
  ;(expiry as { unref?: () => void }).unref?.()
  return {
    end() {
      if (ended) return
      stop()
      publish()
    },
  }
}

/**
 * A sign-in started, re-checked or ended within the focus-watch window. The
 * terminal path closes Settings, so the Installed CLIs row is usually not on
 * screen when the sign-in finishes; when it mounts again it reads fresh rather
 * than trusting a snapshot taken before the sign-in.
 */
export function hasRecentCodevalancheStudioCliSignInActivity(now: number = Date.now()): boolean {
  return now - lastSignInActivityAt <= CODEVALANCHE_STUDIO_CLI_SIGN_IN_FOCUS_WATCH_MS
}

/** Test seam: forget every registration and pending request. */
export function resetCodevalancheStudioCliSignInTerminalForTests(): void {
  host = null
  pending = null
  requestListeners.clear()
  lastSignInActivityAt = Number.NEGATIVE_INFINITY
}
