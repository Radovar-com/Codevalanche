"use client"

import { FullscreenLayer } from "@/components/ui/dialog"

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { usePathname } from "next/navigation"
import { reportCodevalancheStudioPageMounted } from "./codevalancheStudioPageHeartbeatModel"

import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"
import { GlobalSidebar } from "@/app/_components/GlobalSidebar"
import { PageContainer } from "@/app/_components/PageContainer"
import type { CodevalancheShellNotification } from "@/lib/codevalanche/shellNotifications"
import { useCodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession.ts"
import { isCodevalancheRealAccountSession } from "@/lib/codevalanche/session/codevalancheAccountSession.ts"
import { setCodevalancheWelcomeScreenSettled } from "@/lib/codevalanche/session/codevalancheWelcomeScreenVisibility.ts"
import {
  getCodevalancheSessionSnapshot,
  subscribeToCodevalancheSession,
} from "@/lib/codevalanche/session/codevalancheSessionStore.ts"
import { reportCodevalancheDesktopBootMilestone } from "@/lib/desktop/codevalancheDesktopBootMilestoneClient.ts"
import { startCodevalancheDesktopBootRequestTracker } from "@/lib/desktop/codevalancheDesktopBootRequestsInFlight.ts"
import { LoginModal } from "@/app/_components/LoginModal.tsx"
import { CodevalancheAppIconBadgeProvider } from "./CodevalancheAppIconBadge"
import { codevalancheStudioIdentityKey, decideCodevalancheStudioIdentityHandoff } from "./codevalancheStudioIdentityHandoff.ts"
import { useCodevalancheStudioAccountRestoreHold } from "./boot/useCodevalancheStudioAccountRestoreHold.ts"
import { CodevalancheGuestAdoptionProvider } from "./CodevalancheGuestAdoptionDialog"
import {
  CodevalancheStudioBootGateCover,
  CodevalancheStudioBootInputStatus,
  CodevalancheStudioBootGateProvider,
  useCodevalancheStudioBootGate,
} from "./boot/CodevalancheStudioBootGate"
import { CodevalancheStudioFirstSurfaceReadinessProvider } from "./boot/CodevalancheStudioFirstSurfaceReadiness.tsx"
import { resolveCodevalancheStudioBootGateLimitMs } from "./boot/codevalancheStudioBootGateModel.ts"
import { CodevalancheStudioRestoreUnavailable } from "./boot/CodevalancheStudioRestoreUnavailable.tsx"
import { CodevalancheStudioOfflineBanner } from "@/app/studio/_components/CodevalancheStudioOfflineBanner.tsx"
import { CodevalancheWindowControls, CodevalancheWindowCoverCaption } from "@/app/studio/_components/CodevalancheWindowControls.tsx"
import { CodevalancheSafeResetLeftNotice } from "@/app/studio/_components/CodevalancheSafeResetLeftNotice.tsx"
import { CodevalancheDamagedSettingsBanner } from "@/app/studio/_components/CodevalancheDamagedSettingsNotice.tsx"
import { isCodevalancheStudioBareWindowRoute } from "./codevalancheStudioBareWindowRoutes.ts"
import {
  holdCodevalancheStudioBootBackgroundReads,
  startCodevalancheStudioBootAdmissionFallback,
} from "@/lib/ui/codevalancheStudioBackgroundReads"

type StudioLayoutChromeProps = {
  children: ReactNode
  notifications: CodevalancheShellNotification[]
  /**
   * What every Studio page carries besides its own content (guided setup, the
   * close question, toasts). Rendered right after the page, exactly where it
   * used to sit inside `children`, and never in a bare window.
   */
  shellOverlays?: ReactNode
  /** Explicit choice made by the static-only preference preflight. */
  staticGuestChoice?: boolean
}

/**
 * S4: a bare window (the Computer Use mini-window) is its page and nothing
 * else: no chrome, no sidebar with its update poll and bell, no onboarding or
 * quit gate, and none of the chrome's session/boot hooks either. Decided
 * before the chrome mounts so not one of its effects runs there.
 */
export function StudioLayoutChrome(props: StudioLayoutChromeProps) {
  const pathname = usePathname()
  if (isCodevalancheStudioBareWindowRoute(pathname)) return <>{props.children}</>
  return <StudioLayoutShellChrome {...props} />
}

function StudioLayoutShellChrome({
  children,
  notifications,
  shellOverlays,
  staticGuestChoice = false,
}: StudioLayoutChromeProps) {
  const pathname = usePathname()
  const isCodevalancheStudioViewport = pathname === "/studio"
  const locksDocumentViewport = isCodevalancheStudioViewport

  // The shell names a Studio document that loaded and never ran; this is the
  // page saying it runs, on every branch of the chrome (loading, sign-in, Studio).
  useEffect(() => { reportCodevalancheStudioPageMounted() }, [])

  // Speed audit item 3: from the same first render, the boot record can name
  // the reads that have not answered yet (stopped by the studio.interactive line).
  useState(() => isCodevalancheStudioViewport && startCodevalancheDesktopBootRequestTracker())
  // Chrome can mount its badges before the streamed conversation arrives.
  // Take the optional-read budget before any descendant effect can issue work.
  // The bound starts once the session settles, not at this first paint.
  useState(() => {
    if (isCodevalancheStudioViewport) holdCodevalancheStudioBootBackgroundReads({ startFallback: false })
    return true
  })

  const { session, isLoading, sessionGeneration } = useCodevalancheSession()
  useEffect(() => {
    if (!isLoading) startCodevalancheStudioBootAdmissionFallback()
  }, [isLoading])

  /**
   * THE BOOT GATE (owner, 2026-09-11). Launching showed three loading
   * vocabularies in a row — the shell's fake-Studio first frame with an accent
   * rail sweeping its title strip, then the spinner that used to live in the
   * `isLoading` branch below, then real chrome with skeleton rows inside it.
   * One cover replaces all three: the window at its normal size with the mark
   * centred on it, lifted once the first paint's reads have all answered.
   *
   * Declared above every branch because hooks are, and because the gate has to
   * outlive the branch swap: mounting it inside the `isLoading` return and again
   * inside the Studio return would remount it at the exact moment it is meant to
   * be hiding, restarting the breath and flashing the swap it exists to cover.
   */
  /**
   * THE BOUND STRETCHES ONLY WHILE THE SHELL IS WORKING, AND NEVER SHRINKS.
   *
   * Six seconds was landing in the middle of the measured restore distribution
   * (4 530-10 740 ms, twelve boots), and this is the one timeout whose expiry
   * makes things worse rather than better: it reveals the GUEST Studio and then
   * swaps it. `restoreSeen` latches on the first `restoring` frame, so a bound
   * that has been stretched cannot move back under a gate that is still
   * covering — that would reveal the Studio in the middle of the restore the
   * stretch was for.
   */
  /**
   * WHETHER THE SHELL IS STILL WORKING, as opposed to having worked at some
   * point. `restoreSeen` latches so the BOUND cannot shrink back; `restoreRunning`
   * tracks the frames, because what the bound's expiry MEANS depends on whether
   * the restore has settled. A bound that passes while the shell is still
   * restoring must not hand over the Guest Studio (plan box 4).
   *
   * Both come from `useCodevalancheStudioAccountRestoreHold`, which owns the
   * hold, the subscription and the one latch that may exist here — see that
   * module for the boot this was extracted from and what the inline version
   * could not survive.
   */
  const [restoreUnavailableDismissed, setRestoreUnavailableDismissed] = useState(staticGuestChoice)
  // Update health: where no Welcome can open over Studio (an account session,
  // or the restore-unavailable choice already made), the Welcome is decided.
  // Where it can, LoginModal decides it.
  const welcomeCannotOpen = Boolean(session) && (isCodevalancheRealAccountSession(session) || restoreUnavailableDismissed)
  useEffect(() => {
    if (welcomeCannotOpen) setCodevalancheWelcomeScreenSettled(true)
  }, [welcomeCannotOpen])
  /**
   * The gate's register, reached through an indirection that never changes
   * identity.
   *
   * The hold has to be taken before the gate's own effect reads the register,
   * so the holder's hook must run BEFORE `useCodevalancheStudioBootGate` — and
   * the gate needs `restoreStillRunning`, which the holder produces. This ref
   * is what unties that: the holder is handed a stable pair of functions, and
   * the live register is assigned into the ref on the same render, before any
   * effect runs. It also removes the one thing that made the holder's effect
   * re-run at all (see the module comment there): a stable dependency cannot
   * tear a subscription down mid-restore.
   */
  const bootGateRegisterRef = useRef<{
    readonly hold: (id: string, kind?: "essential" | "deferred") => void
    readonly release: (id: string) => void
  } | null>(null)
  const restoreHoldRegister = useMemo(() => ({
    hold: (id: string, kind?: "essential" | "deferred") => { if (!staticGuestChoice) bootGateRegisterRef.current?.hold(id, kind) },
    release: (id: string) => bootGateRegisterRef.current?.release(id),
  }), [staticGuestChoice])
  const { restoreSeen, restoreRunning } = useCodevalancheStudioAccountRestoreHold({
    register: restoreHoldRegister,
  })
  const bootGate = useCodevalancheStudioBootGate({
    sessionSettled: !isLoading,
    restoreStillRunning: restoreRunning && !staticGuestChoice,
    limitMs: resolveCodevalancheStudioBootGateLimitMs({ restoring: restoreSeen }),
  })
  bootGateRegisterRef.current = bootGate.register

  /**
   * THE GATE WAITS FOR THE ACCOUNT RESTORE, NOT ONLY FOR THE SESSION READ.
   *
   * `sessionSettled` above is the session ENDPOINT answering, and on a boot
   * with a stored account it answers Guest several seconds before the shell has
   * finished re-establishing the real one — 3 691 ms on the owner's 17:32 boot.
   * Revealing then paints the composer, and every panel under it, for the wrong
   * tenant. `codevalancheStudioAccountRestoreHold.ts` carries the measurements
   * and `boot/useCodevalancheStudioAccountRestoreHold.ts` the mechanism.
   */

  /**
   * `session.restored` — the first boot milestone the shell cannot see.
   *
   * WHY HERE. The session lifecycle is owned by this chrome, and the fact being
   * reported is "the store published `authenticated`" — which happens when a
   * fetch resolves, not when a render observes it. So this subscribes to the
   * store rather than keying an effect on a snapshot: an effect would date the
   * milestone to the commit that noticed, and on a slow first paint that is a
   * different number.
   *
   * WHY NOT IN THE STORE. Its logic is pure on purpose (no clock, no host), and
   * a milestone report is a host call.
   *
   * GUEST COUNTS. It is the local identity being admitted, and the store does
   * not special-case it. Waiting for an account would leave the milestone
   * absent on every Guest boot, which is most of them.
   *
   * The eager read is not belt-and-braces: `subscribeToCodevalancheSession` is
   * what STARTS the first read, and a listener added after a commit is never
   * replayed, so a store that is already authenticated (a second mount of this
   * chrome in one document) would otherwise never be reported.
   */
  useEffect(() => {
    const report = () => {
      const snapshot = getCodevalancheSessionSnapshot()
      if (snapshot.status !== "authenticated") return
      // One boolean, through the rule the rest of the product already uses for
      // "is this a real account". Nothing identifying reaches the log: the
      // milestone says which KIND of identity was admitted, not whose.
      reportCodevalancheDesktopBootMilestone("session.restored", {
        guest: !isCodevalancheRealAccountSession(snapshot.session),
      })
    }
    const unsubscribe = subscribeToCodevalancheSession(report)
    report()
    return unsubscribe
  }, [])

  // IDENTITY CHANGE = FULL RELOAD. The workspace list under this chrome is
  // server-rendered from the cookie's tenant, and the session hook re-reads
  // on every native `accountAuth.onState` frame. A sign-in from the sidebar
  // menu while Guest is on screen therefore swaps the session (local-dev ->
  // acct-*) without anything re-rendering the projects; a router refresh is
  // not enough either, because every client store keyed on workspace ids
  // (composer drafts, organizer state) belongs to the old tenant. LoginModal
  // already reloads when the session arrives from NOTHING, so this fires only
  // on a change between two live tenants, once, and never on the first read.
  //
  // The account counts too: one that opens the projects Guest left on this
  // computer keeps their tenant, and a window that got no native frame (a
  // second one) would go on showing Guest's settings, name and picture.
  const seenIdentityRef = useRef<string | null>(null)
  const identityOnScreen = session ? codevalancheStudioIdentityKey(session) : null
  useEffect(() => {
    const previous = seenIdentityRef.current
    seenIdentityRef.current = identityOnScreen
    if (previous !== null && identityOnScreen !== null && previous !== identityOnScreen) {
      window.location.reload()
    }
  }, [identityOnScreen])

  /**
   * THE STUDIO STOPS BEFORE THE RELOAD, NOT AFTER IT.
   *
   * The reload above is observed only once the session endpoint has been
   * re-read and React has re-rendered. Boot makes that window long: the account
   * restore landed 10.74 s into the owner's 2026-09-11T14:13:50Z launch, on top
   * of a document that had been rendered for Guest, and the panels mounted
   * against the Guest workspace kept polling — eight `permission.denied`
   * `cross-tenant` refusals in the sidecar's audit log over the next 6.5 s.
   *
   * The native frame carries the new identity and arrives first, so the subtree
   * is unmounted the moment it names one that is not on screen. Unmounting is
   * the whole mechanism: every panel's polling effect runs its cleanup, so no
   * request can be issued for the previous identity's workspace. The reload then
   * happens from the branch below, with nothing left running under it.
   *
   * The refusals themselves are correct and nothing here touches them: the
   * question is only who is still asking.
   */
  const [identitySuperseded, setIdentitySuperseded] = useState(false)
  const sessionRef = useRef<typeof session>(null)
  sessionRef.current = session
  useEffect(() => {
    const host = window as Window & { codevalancheDesktop?: { accountAuth?: {
      onState?: (callback: (state: unknown) => void) => (() => void)
    } } }
    let unsubscribe: (() => void) | undefined
    try {
      unsubscribe = host.codevalancheDesktop?.accountAuth?.onState?.((state) => {
        const decision = decideCodevalancheStudioIdentityHandoff({
          session: sessionRef.current,
          frame: state as Parameters<typeof decideCodevalancheStudioIdentityHandoff>[0]["frame"],
        })
        if (decision === "supersede") setIdentitySuperseded(true)
      })
    } catch { /* An older host without the subscription keeps the reload above. */ }
    return () => unsubscribe?.()
  }, [])
  useEffect(() => {
    if (!identitySuperseded) return
    // One frame after the subtree is gone, so the unmount cleanups have run.
    const handle = window.setTimeout(() => window.location.reload(), 0)
    return () => window.clearTimeout(handle)
  }, [identitySuperseded])

  useEffect(() => {
    if (!locksDocumentViewport) {
      return
    }

    const html = document.documentElement
    const body = document.body
    const previousHtmlOverflow = html.style.overflow
    const previousHtmlOverflowY = html.style.overflowY
    const previousHtmlHeight = html.style.height
    const previousBodyOverflow = body.style.overflow
    const previousBodyHeight = body.style.height

    html.classList.add("studio-viewport-active")
    body.classList.add("studio-viewport-active")
    html.style.overflow = "hidden"
    html.style.overflowY = "hidden"
    html.style.height = "100%"
    body.style.overflow = "hidden"
    body.style.height = "100%"

    return () => {
      html.classList.remove("studio-viewport-active")
      body.classList.remove("studio-viewport-active")
      html.style.overflow = previousHtmlOverflow
      html.style.overflowY = previousHtmlOverflowY
      html.style.height = previousHtmlHeight
      body.style.overflow = previousBodyOverflow
      body.style.height = previousBodyHeight
    }
  }, [locksDocumentViewport])

  if (isCodevalancheStudioViewport) {
    /**
     * A SUPERSEDED IDENTITY IS A RELAUNCH, SO IT GETS THE BOOT PICTURE BACK.
     *
     * The branch below already unmounts the whole Studio subtree the moment the
     * native frame names a different identity — that unmount IS the mechanism
     * that stops the previous identity's pollers, and the cover neither delays
     * it nor keeps anything alive under it. What the cover changes is only what
     * the user looks at for the tick between the unmount and the reload: the
     * mark on the window, the same picture the launch itself shows, rather than
     * an empty rectangle.
     *
     * It is the one case that puts the gate back after it has come down, and it
     * is not an exception to "revealed is terminal": the page is about to be
     * replaced. The phase machine stays terminal; the chrome decides.
     */
    // `inert` + `aria-hidden` rather than only painting over: the surfaces
    // underneath announce themselves. A skeleton region carries
    // `role="status"` and `aria-live="polite"`, so a screen reader would hear
    // "Loading project chats" from behind a cover whose whole point is that the
    // boot says one thing once.
    const covered = identitySuperseded || bootGate.covering
    const coverPhase = identitySuperseded ? "covering" as const : bootGate.phase
    /**
     * ACCESS IS ITS OWN ANSWER, FROM THE SAME AUTHORITY (mandate §12.4).
     *
     * `covered` is about the PICTURE — the mark stays until the whole
     * experience can arrive at once, which is the owner's rule and is not
     * changed here. `interactive` is about ACCESS, and is the same gate
     * evaluated over the ESSENTIAL holds only: identity admission. A durable
     * sidebar width (1 137 ms measured) and a cross-workspace organizer read
     * (236 ms) decide what the first frame LOOKS like and nothing about
     * whether a keystroke is admissible, so they no longer refuse one.
     *
     * A superseded identity is not interactive at any price: that branch exists
     * to stop the previous tenant's surfaces, and a caret in a composer whose
     * workspace is about to be reloaded is the same wrong-tenant write the
     * unmount is there to prevent.
     */
    const interactive = !identitySuperseded && bootGate.interactive
    const identityAdmitted = !identitySuperseded && bootGate.identityAdmitted
    // The user asked for Guest from the explanation: that CHOICE is what makes
    // the app Guest, and it is not undone by the shell publishing another
    // `restoring` frame from its own retry loop.
    const restoreUnavailable = bootGate.restoreUnavailable && !restoreUnavailableDismissed
    // The three branches, as a function rather than as three returns. The cover
    // has to be the SAME element across all three — mounting it in each return
    // would remount it at the exact moment it is meant to be hiding — and the
    // branches keep their original shape so the surface each one is pinned by
    // stays readable as itself.
    const studioBranch = () => {
      /**
       * THE BOUND PASSED WHILE THE SHELL WAS STILL RESTORING (plan box 4).
       *
       * The session endpoint has almost certainly answered by now, and on a boot
       * with a stored account its answer is GUEST — the wrong tenant, the wrong
       * workspaces, the account's model preference unapplied. Revealing that is
       * what the gate's expiry used to do, and the restore landing afterwards
       * then swapped it out from under the user. This branch says what happened
       * instead, keeps the shell's own retry running behind it, and leaves Guest
       * as a button rather than a default. A restore that lands replaces it.
       */
      if (restoreUnavailable) {
        return (
          <FullscreenLayer
            className="flex h-screen flex-col bg-[var(--cv-bg)]"
            inert={covered}
            aria-hidden={covered || undefined}
          >
            <CodevalancheWindowControls />
            <div className="min-h-0 flex-1">
              <CodevalancheStudioRestoreUnavailable
                onContinueAsGuest={() => setRestoreUnavailableDismissed(true)}
              />
            </div>
          </FullscreenLayer>
        )
      }
      // The identity changed under this document: the same frame the signed-out
      // Studio shows while it loads, and nothing of the previous identity
      // mounted beneath it.
      if (identitySuperseded || isLoading) {
        return (
          <FullscreenLayer
            className="flex h-screen flex-col bg-[var(--cv-bg)]"
            inert={covered}
            aria-hidden={covered || undefined}
          >
            {/* The spinner that used to fill this branch is gone: the gate is
                the boot's one indicator. The titlebar stays mounted so the
                window has its controls the instant the cover lifts. */}
            <CodevalancheWindowControls />
          </FullscreenLayer>
        )
      }

      if (!session) {
        return (
          <FullscreenLayer
            className="flex h-screen flex-col bg-[var(--cv-bg)]"
            inert={covered}
            aria-hidden={covered || undefined}
          >
            <CodevalancheWindowControls />
            <LoginModal />
          </FullscreenLayer>
        )
      }

      return (
        <>
        <FullscreenLayer
          data-studio-viewport="true"
          className="flex h-screen min-h-0 flex-col overflow-hidden bg-[var(--cv-bg)]"
          // BOTH ATTRIBUTES, ONE AUTHORITY. They were tied to the cover, which
          // is why a composer that was mounted, enabled and painted refused
          // focus for a second longer than it had any reason to. They stay tied
          // to each other — focus inside an `aria-hidden` subtree is announced
          // to nobody — and now follow access rather than the picture.
          inert={!interactive}
          aria-hidden={!interactive || undefined}
          style={{
            height: "100dvh",
            maxHeight: "100dvh",
            width: "100vw",
            maxWidth: "100vw",
          }}
        >
          {/* No standalone window-controls strip here: the Studio shell's own
              HTML titlebar carries the controls inline (owner decision, one row
              of chrome). The strip stays only on branches without that titlebar:
              loading, sign-in, and the generic non-/studio pages below. */}
          <CodevalancheStudioPanelBoundary name="offline"><CodevalancheStudioOfflineBanner /></CodevalancheStudioPanelBoundary>
          {/* The new tab bar portals in here, and only with its switch on. */}
          <div id="codevalanche-studio-top-bar-slot" className="contents" />
          {pathname === "/studio" ? (
            <CodevalancheStudioPanelBoundary name="global-sidebar" resetKey={sessionGeneration}><GlobalSidebar currentPlatform="codevalanche" notifications={notifications} /></CodevalancheStudioPanelBoundary>
          ) : null}
          <main className="min-h-0 flex-1 overflow-hidden">
            <CodevalancheAppIconBadgeProvider key={`${session.tenantId}:${session.userId}`}>
              {/* Guest -> account adoption lives above the shell: one offer per
                  sign-in no matter which of the shell's layouts is mounted. */}
              <CodevalancheGuestAdoptionProvider session={session} sessionGeneration={sessionGeneration}>{children}{shellOverlays}</CodevalancheGuestAdoptionProvider>
            </CodevalancheAppIconBadgeProvider>
          </main>
          <CodevalancheStudioPanelBoundary name="safe-reset-left"><CodevalancheSafeResetLeftNotice /></CodevalancheStudioPanelBoundary>
          <CodevalancheStudioPanelBoundary name="damaged-settings"><CodevalancheDamagedSettingsBanner /></CodevalancheStudioPanelBoundary>
        </FullscreenLayer>
        {/* B2 (owner, 11 Oct 2026): Sign out re-mints the local Guest session
            at once, so `!session` above is never reached in the packaged app.
            The Welcome is offered over any non-account session, outside the
            viewport's stacking context; LoginModal shows it only for the
            Welcome intent, never to a chosen Guest and never over the
            restore-unavailable choice made above. */}
        {!isCodevalancheRealAccountSession(session) && !restoreUnavailableDismissed ? (
          <div inert={covered} aria-hidden={covered || undefined}>
            <LoginModal overSession />
          </div>
        ) : null}
        </>
      )
    }

    return (
      <CodevalancheStudioBootGateProvider register={bootGate.register}>
        <CodevalancheStudioFirstSurfaceReadinessProvider
          identityAdmitted={identityAdmitted}
          interactive={interactive}
          revealed={coverPhase === "revealed"}
          holdTrace={bootGate.holdTrace}
        >
          {studioBranch()}
        </CodevalancheStudioFirstSurfaceReadinessProvider>
        {/* A07: the cover says, in words, that the surface cannot take input
            yet; the status below covers the window where the cover has lifted
            and the viewport is still inert. Same rule, one statement. */}
        <CodevalancheStudioBootGateCover phase={coverPhase} interactive={interactive} />
        {coverPhase === "revealed" ? <CodevalancheStudioBootInputStatus interactive={interactive} /> : null}
        {/* The caption over every cover: the Welcome, the boot cover, a modal
            backdrop. Hidden by CSS while the titlebar itself is reachable. */}
        <CodevalancheWindowCoverCaption />
      </CodevalancheStudioBootGateProvider>
    )
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[var(--cv-bg)]">
      <CodevalancheWindowControls />
      <CodevalancheWindowCoverCaption />
      <CodevalancheStudioPanelBoundary name="page-sidebar" resetKey={pathname}><GlobalSidebar currentPlatform="studio" notifications={notifications} /></CodevalancheStudioPanelBoundary>
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden md:pt-0 pt-[calc(var(--cv-control-lg)+1px)]">
        <main>
          <PageContainer>{children}{shellOverlays}</PageContainer>
        </main>
      </div>
      <CodevalancheStudioPanelBoundary name="page-settings-notice" resetKey={pathname}><CodevalancheDamagedSettingsBanner standalone /></CodevalancheStudioPanelBoundary>
    </div>
  )
}
