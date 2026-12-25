"use client"

import { CodevalancheWelcomeView } from "./CodevalancheWelcomeView"
import { CodevalancheAccountWorkNotice } from "@/app/studio/_components/CodevalancheAccountWorkNotice"
import { CodevalancheStudioError } from "../studio/_components/codevalancheStudioErrors.ts"
import { useCallback, useEffect, useRef, useState } from "react"
import { useSearchParams } from "next/navigation"
import { useCodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession.ts"
import { isCodevalancheRealAccountSession } from "@/lib/codevalanche/session/codevalancheAccountSession"
import {
  CODEVALANCHE_ACCOUNT_AUTH_ERROR_MESSAGES,
  describeCodevalancheAccountAuthError,
} from "@/lib/codevalanche/session/codevalancheAccountAuthErrorMessages"
import {
  decideCodevalancheAccountAuthReload,
  readCodevalancheAccountReloadStreak,
  writeCodevalancheAccountReloadStreak,
} from "@/lib/codevalanche/session/codevalancheAccountAuthReloadBackoff.ts"
import {
  useCodevalancheStudioLocalization,
  type CodevalancheStudioLocaleKey,
} from "@/lib/localization/codevalancheStudioLocalization.ts"
import { setCodevalancheWelcomeScreenSettled, setCodevalancheWelcomeScreenShown } from "@/lib/codevalanche/session/codevalancheWelcomeScreenVisibility.ts"
import { markCodevalancheStudioDocumentLeaving, reportCodevalancheStudioAwaitingChoice } from "@/app/studio/_components/codevalancheStudioPageHeartbeatModel.ts"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../lib/generated/contracts/workspace-routes/index.ts"

type CodevalancheAccountAuthMode = "signin" | "signup" | "google" | "apple" | "github"
type CodevalancheAccountBroker = "google" | "apple" | "github"
type CodevalancheAccountCapabilities = {
  accounts: "configured" | "disabled" | "misconfigured"
  signup: boolean
  google: boolean
  apple?: boolean
  github?: boolean
  localFallback?: boolean
}
type CodevalancheAccountAuthState = {
  phase:
    | "idle"
    | "restoring"
    | "waiting_browser"
    | "exchanging"
    | "admitting"
    | "success"
    | "error"
  mode?: string | null
  errorCode?: string | null
  capabilities?: CodevalancheAccountCapabilities
}
type CodevalancheAccountAuthResult = { ok?: boolean; state?: CodevalancheAccountAuthState; error?: string }
type CodevalancheWebAccountCapabilities = {
  enabledBrokers: CodevalancheAccountBroker[]
  signup: boolean
  /** Mirrors the bridge capability of the same name: a way in without an account. */
  localFallback: boolean
}
type CodevalancheAccountAuthBridge = {
  start: (mode: CodevalancheAccountAuthMode) => Promise<CodevalancheAccountAuthResult>
  cancel: () => Promise<CodevalancheAccountAuthResult>
  skip?: () => Promise<CodevalancheAccountAuthResult>
  getState: () => Promise<CodevalancheAccountAuthResult>
  onState: (callback: (state: CodevalancheAccountAuthState) => void) => () => void
}
type CodevalancheDesktopAccountBridge = { codevalancheDesktop?: { accountAuth?: CodevalancheAccountAuthBridge } }

/**
 * The refusal vocabulary lives in `codevalancheAccountAuthErrorMessages.ts`.
 * W2-BOOT added a persistent account notice for the restore failures this
 * modal cannot always be reached for — it renders nothing once the user has
 * chosen Guest — and the two have to name the same reason with the same words.
 */
const CODEVALANCHE_ACCOUNT_CHOICE_KEY = "codevalanche-account-choice"
const WEB_AUTH_ROUTES: Record<CodevalancheAccountAuthMode, string> = {
  signin: `${codevalancheRoutePath("/api/codevalanche/auth/web/start")}?mode=signin`,
  signup: `${codevalancheRoutePath("/api/codevalanche/auth/web/start")}?mode=signup`,
  google: `${codevalancheRoutePath("/api/codevalanche/auth/web/start")}?mode=google`,
  apple: `${codevalancheRoutePath("/api/codevalanche/auth/web/start")}?mode=apple`,
  github: `${codevalancheRoutePath("/api/codevalanche/auth/web/start")}?mode=github`,
}

/**
 * The per-window store the reload streak is carried in.
 *
 * `sessionStorage` throws outright in a few browser configurations rather than
 * returning null, and a welcome screen that cannot render because the bound
 * could not be read would be worse than the loop it bounds — so this answers
 * `null` and the backoff module treats that as "no streak known".
 */
function reloadStreakStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage
  } catch {
    return null
  }
}

function isCodevalancheAccountAuthState(value: unknown): value is CodevalancheAccountAuthState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  // `restoring` belongs here or the boot's own in-flight frame is read as an
  // unrecognised state and turned into a generic error on the welcome screen.
  return ["idle", "restoring", "waiting_browser", "exchanging", "admitting", "success", "error"]
    .includes((value as { phase?: unknown }).phase as string)
}

/**
 * `overSession` (owner, 11 Oct 2026 — B2): the packaged shell re-mints the
 * local Guest session the moment an account signs out, so the Studio chrome
 * also offers this screen over a session that is not an account. There it
 * answers only the Welcome question: never to a Guest the user chose (as
 * everywhere), never without native accounts to sign in to, and never for a
 * restore frame — those belong to the boot gate, the restore-unavailable
 * screen and the sidebar notice.
 */
export function LoginModal({ overSession = false }: { readonly overSession?: boolean } = {}) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const { session, isLoading, status: sessionStatus } = useCodevalancheSession()
  const searchParams = useSearchParams()
  const [authState, setAuthState] = useState<CodevalancheAccountAuthState>({ phase: "idle" })
  const [webCapabilities, setWebCapabilities] = useState<CodevalancheWebAccountCapabilities | null>(null)
  const [localError, setLocalError] = useState<CodevalancheStudioLocaleKey | null>(null)
  const [accountChoiceLoaded, setAccountChoiceLoaded] = useState(false)
  const [guestChosen, setGuestChosen] = useState(false)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const primaryActionRef = useRef<HTMLButtonElement | null>(null)
  const restoreFocusRef = useRef<Element | null>(null)
  const reloadedRef = useRef(false)
  const authRevisionRef = useRef(0)

  /**
   * WHY THE WELCOME SCREEN NAMES AN EXPIRY (review finding 2).
   *
   * `expired` and `revoked` both land here with no session, and until now they
   * landed identically: the plain welcome screen, with no statement of what
   * happened. An expiry has a remedy the reader can act on — sign in again and
   * nothing is lost — and a revocation does not, so saying nothing is the one
   * answer that is wrong for both. Only the expiry gets a line; a revocation
   * keeps the plain welcome screen rather than being given a reassurance that
   * would not be true, and a bridge error still wins, because it describes the
   * attempt the reader just made rather than the session they had before it.
   */
  const welcomeNotice: CodevalancheStudioLocaleKey | null = localError
    ?? (sessionStatus === "expired" ? "studio.account.error.sessionExpired" : null)

  const bridge = typeof window !== "undefined"
    ? (window as Window & CodevalancheDesktopAccountBridge).codevalancheDesktop?.accountAuth
    : undefined
  const realAccountSession = isCodevalancheRealAccountSession(session)
  const nativeConfigured = Boolean(
    bridge
    && authState.capabilities?.accounts === "configured",
  )
  const nativeLocalFallback = Boolean(
    bridge
    && authState.capabilities?.localFallback === true
    && typeof bridge.skip === "function",
  )

  // Whether THIS document watched an auth flow progress (see `busy` below).
  const flowSeenRef = useRef(false)
  const applyAuthState = useCallback((state: unknown, snapshot = false): boolean => {
    if (!isCodevalancheAccountAuthState(state)) {
      setLocalError(describeCodevalancheAccountAuthError(undefined))
      return false
    }
    if (["restoring", "waiting_browser", "exchanging", "admitting"].includes(state.phase)) flowSeenRef.current = true
    setAccountChoiceLoaded(true)
    setAuthState((current) => ({
      ...current,
      ...state,
      capabilities: state.capabilities ?? current.capabilities,
    }))
    if (state.phase === "error") {
      setLocalError(state.mode === "skip" && state.errorCode !== "skip_unavailable"
        ? "studio.account.error.skipFailed"
        : describeCodevalancheAccountAuthError(state.errorCode))
      return false
    }
    if ((state.phase === "success" && state.mode === "skip") || (state.phase === "idle" && state.mode === "skip")) {
      // The native profile owns this choice. The browser key is only a web
      // preference and a compatibility hint; blocked storage cannot stop Guest.
      try { window.localStorage.setItem(CODEVALANCHE_ACCOUNT_CHOICE_KEY, "guest") } catch {}
      setGuestChosen(true)
      setLocalError(null)
      if (state.phase === "success" && !snapshot && !reloadedRef.current) {
        reloadedRef.current = true
        // The next document proves the update, never this one (Astra, 4 Dec 2026).
        markCodevalancheStudioDocumentLeaving()
        window.setTimeout(() => window.location.reload(), 100)
      }
    } else if (state.phase === "success" && !isLoading && !reloadedRef.current) {
      // THE RELOAD IS BOUNDED ACROSS DOCUMENTS (H95).
      //
      // `reloadedRef` is a ref in the document this reload throws away, so on
      // its own it bounds nothing: `success` is the shell's terminal phase after
      // a boot restore and is still true for the next document, which schedules
      // the reload again. On the owner's 0.2.7774 that turned a sidecar restart
      // into a page reloading about twice a second for as long as the window was
      // open — 109 refused settings reads in 55 s.
      //
      // The streak lives in `sessionStorage`, which is the only storage that
      // survives `location.reload()` and still dies with the window. The first
      // delay is unchanged at 400 ms, so a session the shell is re-establishing
      // still lands at once; see `codevalancheAccountAuthReloadBackoff.ts`.
      const decision = decideCodevalancheAccountAuthReload({
        streak: readCodevalancheAccountReloadStreak(reloadStreakStorage()),
        nowMs: Date.now(),
      })
      if (decision.reload) {
        try { window.localStorage.removeItem(CODEVALANCHE_ACCOUNT_CHOICE_KEY) } catch {}
        reloadedRef.current = true
        writeCodevalancheAccountReloadStreak(reloadStreakStorage(), decision.streak)
        markCodevalancheStudioDocumentLeaving()
        window.setTimeout(() => window.location.reload(), decision.delayMs)
      }
    }
    return true
  }, [isLoading])

  useEffect(() => {
    if (bridge) return
    try { setGuestChosen(window.localStorage.getItem(CODEVALANCHE_ACCOUNT_CHOICE_KEY) === "guest") } catch {}
    setAccountChoiceLoaded(true)
  }, [bridge])

  useEffect(() => {
    if (nativeConfigured) {
      setWebCapabilities(null)
      return
    }
    const controller = new AbortController()
    void requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/auth/web/capabilities"), {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        // A 503 here is the IdP being unavailable, not the endpoint failing:
        // the body still carries `localFallback`, and that is the one offer
        // that works when no identity provider does. Refusing to read it was
        // what left this screen with nothing to click.
        const payload = await response.json() as Partial<CodevalancheWebAccountCapabilities>
        if (!response.ok && payload?.localFallback !== true) {
          throw new CodevalancheStudioError("web_capabilities_unavailable")
        }
        return payload
      })
      .then((capabilities) => {
        const enabledBrokers = Array.isArray(capabilities.enabledBrokers)
          ? capabilities.enabledBrokers.filter((broker): broker is CodevalancheAccountBroker =>
              broker === "google" || broker === "apple" || broker === "github")
          : []
        setWebCapabilities({
          enabledBrokers,
          signup: capabilities.signup === true,
          localFallback: capabilities.localFallback === true,
        })
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return
        setWebCapabilities({ enabledBrokers: [], signup: false, localFallback: false })
      })
    return () => controller.abort()
  }, [nativeConfigured])

  useEffect(() => {
    const errorCode = searchParams.get("authError")
    if (errorCode) setLocalError(CODEVALANCHE_ACCOUNT_AUTH_ERROR_MESSAGES[errorCode] ?? "studio.account.error.didNotComplete")
  }, [searchParams])

  useEffect(() => {
    if (!bridge) return
    let cancelled = false
    let unsubscribe = () => {}
    const revision = authRevisionRef.current
    try {
      unsubscribe = bridge.onState((state) => {
        if (!cancelled) {
          authRevisionRef.current += 1
          applyAuthState(state)
        }
      })
    } catch {
      setAccountChoiceLoaded(true)
      setLocalError(describeCodevalancheAccountAuthError(undefined))
    }
    void bridge.getState().then((result) => {
      if (cancelled || authRevisionRef.current !== revision) return
      setAccountChoiceLoaded(true)
      if (result?.ok === true) {
        applyAuthState(result.state, true)
        return
      }
      setLocalError(describeCodevalancheAccountAuthError(result?.error || result?.state?.errorCode))
    }).catch(() => {
      if (!cancelled && authRevisionRef.current === revision) {
        setAccountChoiceLoaded(true)
        setLocalError(describeCodevalancheAccountAuthError(undefined))
      }
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [applyAuthState, bridge])

  const overSessionHidden = overSession
    && (!nativeConfigured || authState.mode === "restore" || authState.phase === "restoring")
  // The guided setup waits while this screen is up (see the module). Same
  // conditions as the two returns below, so the report means "drawn".
  const welcomeShown = !(isLoading || !accountChoiceLoaded || realAccountSession || (session && guestChosen))
    && !overSessionHidden
  // Decided: on screen, or known not to be (an account, a chosen Guest).
  const welcomeSettled = !isLoading && (accountChoiceLoaded || realAccountSession || Boolean(session && guestChosen))
  useEffect(() => {
    setCodevalancheWelcomeScreenShown(welcomeShown)
    setCodevalancheWelcomeScreenSettled(welcomeSettled)
    // Update health: a start that waits for the person's choice is not a failed start.
    if (welcomeShown) return reportCodevalancheStudioAwaitingChoice()
  }, [welcomeShown, welcomeSettled])
  useEffect(() => () => {
    setCodevalancheWelcomeScreenShown(false)
    setCodevalancheWelcomeScreenSettled(false)
  }, [])
  useEffect(() => {
    if (isLoading || !accountChoiceLoaded || realAccountSession || (session && guestChosen) || overSessionHidden) return
    restoreFocusRef.current = document.activeElement
    primaryActionRef.current?.focus()
    return () => {
      const previous = restoreFocusRef.current
      if (previous instanceof HTMLElement && document.contains(previous)) previous.focus()
    }
  }, [accountChoiceLoaded, guestChosen, isLoading, overSessionHidden, realAccountSession, session])

  if (isLoading || !accountChoiceLoaded || realAccountSession || (session && guestChosen)) return null
  if (overSessionHidden) return null

  const isWaiting = authState.phase === "waiting_browser"
  const isFinishing = authState.phase === "exchanging" || authState.phase === "admitting"
  const isSkipping = authState.mode === "skip" && (isFinishing || authState.phase === "success")
  // Native Guest withdraws the restore before choosing the local identity.
  // Account controls wait for that flow; Guest remains available offline.
  // `success` is the shell's TERMINAL phase after a boot restore and stays in
  // its state for the life of the process. It only means "still completing" when
  // this document saw the flow run (a sign-in it started, or a restore/skip it
  // watched). A modal shown later — e.g. after a session re-read failed — must
  // not spin "Completing sign-in…" forever on a phase that finished long ago
  // (owner, 0.2.7187, 2026-09-12).
  // Waiting for the browser is not busy: a person who closed it too early picks
  // a way in again with one click, and the new attempt replaces the old one.
  const busy =
    isFinishing || authState.phase === "restoring"
    || (authState.phase === "success" && (isSkipping || flowSeenRef.current))
  // Both desktop and web render from the operator's resolved configuration.
  // The web endpoint publishes only booleans/provider names, never IdP secrets.
  const brokerAvailable = (broker: CodevalancheAccountBroker): boolean =>
    (nativeConfigured
      ? authState.capabilities?.[broker] === true
      : webCapabilities?.enabledBrokers.includes(broker) === true)
  // Both arms answer the same question — "can this host let someone in without
  // an account?" — from their own capability report. The bridge one was the
  // only one wired, so the welcome screen in a browser had no way in at all.
  const canSkip = nativeLocalFallback || webCapabilities?.localFallback === true
  const canSignup = nativeConfigured
    ? authState.capabilities?.signup === true
    : webCapabilities?.signup === true

  const applyBridgeResult = (result: CodevalancheAccountAuthResult | undefined, revision?: number) => {
    if (revision !== undefined && authRevisionRef.current !== revision) return
    if (result?.ok === true) {
      applyAuthState(result.state)
      return
    }
    setAuthState((current) => current.mode === "skip" ? { ...current, phase: "idle", mode: null } : current)
    setLocalError(describeCodevalancheAccountAuthError(result?.error || result?.state?.errorCode))
  }

  const startAccountAuth = async (mode: CodevalancheAccountAuthMode) => {
    const revision = ++authRevisionRef.current
    setLocalError(null)
    if (!nativeConfigured) {
      window.location.assign(WEB_AUTH_ROUTES[mode])
      return
    }
    try {
      applyBridgeResult(await bridge!.start(mode), revision)
    } catch {
      if (authRevisionRef.current === revision) setLocalError(describeCodevalancheAccountAuthError(undefined))
    }
  }

  const skipForNow = async () => {
    const revision = ++authRevisionRef.current
    setLocalError(null)
    if (nativeLocalFallback) {
      setAuthState((current) => ({ ...current, phase: "admitting", mode: "skip" }))
      try {
        applyBridgeResult(await bridge!.skip!(), revision)
      } catch {
        if (authRevisionRef.current === revision) {
          setAuthState((current) => ({ ...current, phase: "idle", mode: null }))
          setLocalError("studio.account.error.skipFailed")
        }
      }
      return
    }
    // No shell to report a session the boot already established, so the web
    // arm asks the host to mint one. The route is fenced (development, an
    // explicit opt-in, the local-dev adapter, no enterprise auth, loopback
    // only) and 404s anywhere else — this button simply cannot appear where
    // it would not work, because the same gate decides `localFallback`.
    //
    // FETCHED, NOT NAVIGATED. Sending the document to the route made the
    // browser label it `Sec-Fetch-Site: same-site` whenever the page was on
    // `localhost` and the app had been opened on `127.0.0.1` (same site,
    // different origin), and the desktop request gate admits only
    // `same-origin` or `none` — so the click landed on the gate's refusal
    // JSON instead of the app. A same-origin fetch carries the right
    // metadata, the cookie still arrives on the response, and the reload
    // that follows is an ordinary page load.
    if (webCapabilities?.localFallback === true) {
      try {
        const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/auth/dev-signin"), {
          headers: { accept: "application/json" },
          credentials: "same-origin",
          cache: "no-store",
        })
        if (!response.ok || (await response.json().catch(() => null))?.ok !== true) {
          setLocalError("studio.account.error.skipUnavailable")
          return
        }
        window.localStorage.setItem(CODEVALANCHE_ACCOUNT_CHOICE_KEY, "guest")
        window.location.reload()
      } catch {
        setLocalError("studio.account.error.skipFailed")
      }
      return
    }
    setLocalError("studio.account.error.skipUnavailable")
  }

  const showGoogle = brokerAvailable("google")
  const showApple = brokerAvailable("apple")
  const showGithub = brokerAvailable("github")

  return <CodevalancheWelcomeView studioT={studioT} dialogRef={dialogRef} primaryActionRef={primaryActionRef}
    showGoogle={showGoogle} showApple={showApple} showGithub={showGithub}
    busy={busy} isSkipping={isSkipping} isWaiting={isWaiting} isFinishing={isFinishing} canSkip={canSkip}
    subtitle={<>{studioT("studio.account.welcomeSubtitle")}<CodevalancheAccountWorkNotice /></>}
    welcomeNotice={welcomeNotice ? studioT(welcomeNotice) : null} noticeTestId={localError ? "welcome-error" : "welcome-session-expired"}
    startAccountAuth={startAccountAuth} skipForNow={skipForNow}
    bridge={bridge} applyBridgeResult={applyBridgeResult} setLocalError={setLocalError} canSignup={canSignup}
    introEligible={Boolean(bridge)} />
}
