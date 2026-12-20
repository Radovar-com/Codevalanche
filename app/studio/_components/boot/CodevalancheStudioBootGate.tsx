"use client"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { resolveCodevalancheWindowControlsModel } from "@/app/studio/_components/codevalancheWindowControlsModel"
import {
  canCodevalancheStudioIssueIdentityScopedRead,
  CODEVALANCHE_STUDIO_BOOT_GATE_DEFERRED_GRACE_MS,
  CODEVALANCHE_STUDIO_BOOT_GATE_FADE_MS,
  CODEVALANCHE_STUDIO_BOOT_INPUT_STATUS_DELAY_MS,
  CODEVALANCHE_STUDIO_BOOT_GATE_LIMIT_MS,
  isCodevalancheStudioIdentityAdmitted,
  nextCodevalancheStudioBootGatePhase,
  resolveCodevalancheStudioBootOutcome,
  resolveCodevalancheStudioFirstSurfaceInteractive,
  serializeCodevalancheStudioBootHoldTrace,
  shouldCodevalancheStudioAnnounceBootInputUnavailable,
  type CodevalancheStudioBootGatePhase,
  type CodevalancheStudioBootHoldTraceEntry,
  type CodevalancheStudioBootHoldKind,
  type CodevalancheStudioBootOutcome,
} from "./codevalancheStudioBootGateModel"

/**
 * THE BOOT GATE: the whole window, the mark, a slow breath, nothing else.
 *
 * See `codevalancheStudioBootGateModel.ts` for the owner's report and the
 * phases. This file is the mechanism:
 *
 *   - `useCodevalancheStudioBootGate` lives in `StudioLayoutChrome`, which is
 *     the one component mounted for every Studio first paint, on the server and
 *     in the client, before anything below it exists.
 *   - `useCodevalancheStudioBootHold` is how a surface says "the first paint is
 *     not finished until I have read what I need". A holder registers in a
 *     LAYOUT effect, so the hold exists before the gate's own effect can look at
 *     the register — the ordering is what keeps the gate from lifting in the one
 *     commit between "session settled" and "the shell mounted".
 *
 * The register is a ref, and every read of it happens inside an effect rather
 * than during render. React flushes a commit's passive effects before it
 * re-renders for a state update raised in that commit's layout effects, so a
 * `pendingHolds` captured during render can be a frame stale in exactly the
 * situation that matters. The ref cannot be: `hold` mutates it synchronously.
 */

type CodevalancheStudioBootGateRegister = {
  /**
   * `kind` says what the hold is allowed to block; it defaults to `essential`,
   * so a caller that does not pass one keeps the pre-D7 behaviour exactly.
   */
  readonly hold: (id: string, kind?: CodevalancheStudioBootHoldKind) => void
  readonly release: (id: string) => void
}

const CodevalancheStudioBootGateContext =
  createContext<CodevalancheStudioBootGateRegister | null>(null)

/** `useLayoutEffect` warns when it runs during a server render; this does not. */
const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect

export type CodevalancheStudioBootGateController = {
  readonly phase: CodevalancheStudioBootGatePhase
  /** The mark is on screen: the whole experience is still arriving at once. */
  readonly covering: boolean
  /**
   * THE FIRST SURFACE MAY TAKE INPUT — the state the viewport's `inert` and
   * `aria-hidden` follow, and the state the `studio.interactive` milestone is
   * read from. Same rule as `covering`, asked about the ESSENTIAL holds only:
   * a remote read whose job is that nothing snaps after the reveal delays the
   * PICTURE and no longer refuses a keystroke. See the model.
   */
  readonly interactive: boolean
  /**
   * The identity under the surface has been admitted: the session endpoint has
   * answered AND the shell is not still re-establishing a stored account. The
   * fence every on-behalf-of read consults before it asks anything remote.
   */
  readonly identityAdmitted: boolean
  /**
   * The bound passed while the shell was still restoring the stored account, so
   * the identity is NOT known and revealing would publish Guest. The chrome
   * renders the explanation instead; see `resolveCodevalancheStudioBootOutcome`.
   */
  readonly restoreUnavailable: boolean
  /** Bounded page-clock trace for the installed boot receipt. */
  readonly holdTrace: string
  readonly register: CodevalancheStudioBootGateRegister
}

export function useCodevalancheStudioBootGate(input: {
  readonly sessionSettled: boolean
  /**
   * The shell has published `restoring` and has not published a settling frame.
   * The one input that decides what the bound's expiry MEANS (plan box 4).
   */
  readonly restoreStillRunning?: boolean
  /** Test seam: the suite drives the bound rather than waiting six seconds. */
  readonly limitMs?: number
  readonly fadeMs?: number
  /** Test seam: the suite drives the picture-only deferred grace. */
  readonly deferredGraceMs?: number
}): CodevalancheStudioBootGateController {
  const limitMs = input.limitMs ?? CODEVALANCHE_STUDIO_BOOT_GATE_LIMIT_MS
  const fadeMs = input.fadeMs ?? CODEVALANCHE_STUDIO_BOOT_GATE_FADE_MS
  const deferredGraceMs = input.deferredGraceMs ?? CODEVALANCHE_STUDIO_BOOT_GATE_DEFERRED_GRACE_MS
  const holds = useRef<Set<string>>(new Set())
  const holdTrace = useRef<Map<string, CodevalancheStudioBootHoldTraceEntry>>(new Map())
  // The essential subset, as its own set rather than a map lookup at read time:
  // both counts are read from a REF inside an effect (see the header), and a
  // second set keeps that read a single `.size` with no allocation per commit.
  const essentialHolds = useRef<Set<string>>(new Set())
  const [holdRevision, bump] = useReducer((count: number) => count + 1, 0)
  const [phase, setPhase] = useState<CodevalancheStudioBootGatePhase>("covering")
  const [timedOut, setTimedOut] = useState(false)
  const [deferredGraceElapsed, setDeferredGraceElapsed] = useState(false)
  const deferredGraceDeadlineMs = useRef<number | null>(null)
  const [outcome, setOutcome] = useState<CodevalancheStudioBootOutcome>("cover")
  const [interactive, setInteractive] = useState(false)
  const sessionSettledRef = useRef(input.sessionSettled)
  sessionSettledRef.current = input.sessionSettled
  const restoreStillRunningRef = useRef(input.restoreStillRunning === true)
  restoreStillRunningRef.current = input.restoreStillRunning === true

  const hold = useCallback((id: string, kind: CodevalancheStudioBootHoldKind = "essential") => {
    if (holds.current.has(id)) return
    holds.current.add(id)
    holdTrace.current.set(id, {
      id,
      kind,
      heldAtMs: performance.now(),
      releasedAtMs: null,
    })
    if (kind === "essential") essentialHolds.current.add(id)
    bump()
  }, [])

  const release = useCallback((id: string) => {
    const removed = holds.current.delete(id)
    const removedEssential = essentialHolds.current.delete(id)
    if (!removed && !removedEssential) return
    const held = holdTrace.current.get(id)
    if (held && held.releasedAtMs === null) {
      holdTrace.current.set(id, { ...held, releasedAtMs: performance.now() })
    }
    bump()
  }, [])

  useEffect(() => {
    if (phase !== "covering") return
    const timer = window.setTimeout(() => setTimedOut(true), limitMs)
    return () => window.clearTimeout(timer)
  }, [limitMs, phase])

  useEffect(() => {
    if (phase !== "covering" || deferredGraceElapsed) return
    let deadlineMs = deferredGraceDeadlineMs.current
    if (deadlineMs === null) {
      if (!sessionSettledRef.current || essentialHolds.current.size > 0 || holds.current.size === 0) return
      deadlineMs = performance.now() + Math.max(0, deferredGraceMs)
      deferredGraceDeadlineMs.current = deadlineMs
    }
    // Once the first deferred-only picture becomes eligible, its deadline is
    // fixed. Releasing one sidebar hold while another registers may rerun this
    // effect, but it may only consume the remaining budget, never mint another
    // full grace period. A later essential hold still blocks through the
    // readiness model even if this picture-only deadline elapses behind it.
    const remainingMs = Math.max(0, deadlineMs - performance.now())
    if (remainingMs === 0) {
      setDeferredGraceElapsed(true)
      return
    }
    const timer = window.setTimeout(() => setDeferredGraceElapsed(true), remainingMs)
    return () => window.clearTimeout(timer)
  }, [deferredGraceElapsed, deferredGraceMs, holdRevision, input.sessionSettled, phase])

  // No dependency array on purpose: the readiness is read from the REGISTER,
  // not from a render-time snapshot of it, so this has to look after every
  // commit rather than only when a value it captured changed. The early return
  // makes every look after the first reveal free.
  // NOT GUARDED BY THE PHASE, unlike the phase transition below it. The
  // explanation an expired bound puts on screen has to come DOWN again when the
  // shell finally settles — a restore that lands at 15 s must hand over the real
  // Studio, and `revealed` is terminal, so a computation that stopped at the
  // reveal would leave the explanation up for the life of the process.
  useEffect(() => {
    const readiness = {
      sessionSettled: sessionSettledRef.current,
      pendingHolds: holds.current.size,
      pendingEssentialHolds: essentialHolds.current.size,
      deferredGraceElapsed,
      timedOut,
      restoreStillRunning: restoreStillRunningRef.current,
    }
    const resolved = resolveCodevalancheStudioBootOutcome(readiness)
    if (resolved !== outcome) setOutcome(resolved)
    // Computed from the SAME readiness, in the same look, so access and the
    // cover can never disagree about what has and has not answered. Monotone
    // on purpose: a hold taken after the surface was already usable is an
    // in-app loading state, and re-arming `inert` around a live caret would
    // blur whoever is typing.
    const resolvedInteractive = resolveCodevalancheStudioFirstSurfaceInteractive(readiness)
    if (resolvedInteractive && !interactive) setInteractive(true)
    if (phase !== "covering") return
    // An unfinished restore lifts the cover too — the explanation replaces it,
    // and a cover that never comes down is the permanent logo the bound exists
    // to prevent. What it must NOT do is hand over the Guest Studio.
    const next = nextCodevalancheStudioBootGatePhase({ phase, ready: resolved !== "cover", fadeElapsed: false })
    if (next !== phase) setPhase(next)
  })

  useEffect(() => {
    if (phase !== "revealing") return
    const timer = window.setTimeout(
      () => setPhase((current) =>
        nextCodevalancheStudioBootGatePhase({ phase: current, ready: true, fadeElapsed: true })),
      fadeMs,
    )
    return () => window.clearTimeout(timer)
  }, [fadeMs, phase])

  const register = useMemo<CodevalancheStudioBootGateRegister>(
    () => ({ hold, release }),
    [hold, release],
  )

  return {
    phase,
    covering: phase === "covering",
    interactive,
    // The D7 law, with the W2-BOOT floor under it: a surface that is already
    // taking input has an admitted identity by construction, so a boot whose
    // restore signal went missing can no longer leave the model catalog
    // unrequested for the life of the process. See the model.
    identityAdmitted: canCodevalancheStudioIssueIdentityScopedRead({
      identityAdmitted: isCodevalancheStudioIdentityAdmitted({
        sessionSettled: input.sessionSettled,
        restoreStillRunning: input.restoreStillRunning,
      }),
      interactive,
    }),
    restoreUnavailable: outcome === "explain-unavailable",
    holdTrace: serializeCodevalancheStudioBootHoldTrace([...holdTrace.current.values()]),
    register,
  }
}

/**
 * Hold the boot gate open until this surface has what its first paint needs.
 *
 * Returns the release. Calling it twice, or after the gate is gone, is a no-op:
 * a holder should be able to release from whichever of its own settle paths
 * arrives first without tracking which one did.
 *
 * Outside a gated tree (the standalone settings route, a test that mounts the
 * surface alone) the context is absent and both halves are no-ops, so a surface
 * can hold unconditionally.
 *
 * `kind` says what the hold may block, and is `essential` unless a holder has
 * decided otherwise: a remote read whose only job is that the picture does not
 * snap after the reveal is `deferred` and must not refuse a keystroke.
 */
export function useCodevalancheStudioBootHold(
  id: string,
  kind: CodevalancheStudioBootHoldKind = "essential",
): () => void {
  const register = useContext(CodevalancheStudioBootGateContext)
  const released = useRef(false)

  useIsomorphicLayoutEffect(() => {
    if (released.current) return
    register?.hold(id, kind)
    return () => register?.release(id)
  }, [id, kind, register])

  return useCallback(() => {
    if (released.current) return
    released.current = true
    register?.release(id)
  }, [id, register])
}

export function CodevalancheStudioBootGateProvider(input: {
  readonly register: CodevalancheStudioBootGateRegister
  readonly children: ReactNode
}) {
  return (
    <CodevalancheStudioBootGateContext.Provider value={input.register}>
      {input.children}
    </CodevalancheStudioBootGateContext.Provider>
  )
}

/**
 * The cover itself.
 *
 * The mark is painted as a MASK over a token colour rather than drawn inline:
 * `tests/codevalanche-brand-assets.test.mts` forbids a surface from carrying its
 * own copy of the geometry, and an `<img>` of the white master would be
 * invisible on the light theme. One element, one asset, correct in both themes.
 *
 * The drag attribute is carried by the cover because the cover is, for the
 * length of the boot, the entire window: the renderer-drawn titlebar under it is
 * inert, and a frameless window that cannot be moved while it starts is a
 * regression the shell's own first frame does not have either.
 */
export function CodevalancheStudioBootGateCover(input: {
  readonly phase: CodevalancheStudioBootGatePhase
  /**
   * The same `interactive` the viewport's `inert` follows. REQUIRED: it was
   * optional "for an older caller" that never existed, and the fallback did the
   * opposite of what it documented — `input.interactive === true` reads an
   * absent prop as NOT interactive, which is the value that ARMS the
   * "you can't type yet" announcement rather than suppressing it. A caller that
   * cannot say whether its surface takes input has no business deciding whether
   * to tell the reader it does not.
   */
  readonly interactive: boolean
}) {
  const [dragRegionAttribute, setDragRegionAttribute] = useState<string | null>(null)
  const announce = useCodevalancheStudioBootInputUnavailableAnnouncement(input.interactive)

  useEffect(() => {
    const candidate = (window as Window & {
      codevalancheDesktop?: { windowControls?: unknown }
    }).codevalancheDesktop?.windowControls
    setDragRegionAttribute(resolveCodevalancheWindowControlsModel(candidate)?.dragRegionAttribute ?? null)
  }, [])

  if (input.phase === "revealed") return null
  return (
    <div
      data-testid="codevalanche-studio-boot-gate"
      data-codevalanche-boot-gate={input.phase}
      className="codevalanche-boot-gate"
      role="status"
      aria-live="polite"
      aria-busy={input.phase === "covering"}
      {...(dragRegionAttribute ? { [dragRegionAttribute]: "" } : {})}
    >
      <span className="codevalanche-boot-gate__mark" aria-hidden="true" />
      <span className="sr-only">{studioT("studio.core.loading")}</span>
      {/* A07: a boot that refuses keystrokes has to say so in words a sighted
          reader sees, not only in an `sr-only` label. Held back for
          `CODEVALANCHE_STUDIO_BOOT_INPUT_STATUS_DELAY_MS` so a fast boot is
          still just the mark. `aria-hidden` because the live region above
          already announces the state to a screen reader; a second announcement
          of the same fact is noise. */}
      {announce ? (
        <span
          data-testid="codevalanche-studio-boot-input-status"
          aria-hidden="true"
          className="codevalanche-boot-gate__status"
        >
          {studioT("studio.core.bootPreparing")}
          {" — "}
          {studioT("studio.core.bootInputNotReady")}
        </span>
      ) : null}
    </div>
  )
}

/**
 * The SAME statement, for the window where the cover has already lifted and the
 * viewport is still `inert`.
 *
 * That window should be short — it is the commit between the reveal and
 * identity admission — but it is the one the owner's A07 finding is about,
 * because there is nothing on screen to explain it: the Studio is fully
 * painted, the composer looks live, and every key goes nowhere. The 2026-09-13
 * boots stayed in it until the gate's bound expired.
 */
export function CodevalancheStudioBootInputStatus(input: {
  readonly interactive: boolean
}) {
  const announce = useCodevalancheStudioBootInputUnavailableAnnouncement(input.interactive)
  if (!announce) return null
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="codevalanche-studio-boot-input-status"
      className="codevalanche-boot-input-status"
    >
      {studioT("studio.core.bootPreparing")}
      {" — "}
      {studioT("studio.core.bootInputNotReady")}
    </div>
  )
}

/**
 * The delay, as a hook, so both surfaces above start their clock from the same
 * place — the mount of the boot — and neither can drift from the other.
 */
function useCodevalancheStudioBootInputUnavailableAnnouncement(interactive: boolean): boolean {
  const [elapsedMs, setElapsedMs] = useState(0)
  useEffect(() => {
    if (interactive) return
    const timer = window.setTimeout(
      () => setElapsedMs(CODEVALANCHE_STUDIO_BOOT_INPUT_STATUS_DELAY_MS),
      CODEVALANCHE_STUDIO_BOOT_INPUT_STATUS_DELAY_MS,
    )
    return () => window.clearTimeout(timer)
  }, [interactive])
  return shouldCodevalancheStudioAnnounceBootInputUnavailable({ interactive, elapsedMs })
}
