'use client'

import { createContext, useContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  beginCodevalancheSessionBoundRequest,
  mayCodevalancheSessionBoundRequestPublish,
  refreshCodevalancheSession,
  useCodevalancheSession,
} from '@/lib/codevalanche/session/useCodevalancheSession.ts'
import { CodevalancheStudioBootstrapFlightContext } from '@/app/studio/_components/boot/CodevalancheStudioBootstrapFlightContext.tsx'
import { getCodevalancheSessionSnapshot } from '@/lib/codevalanche/session/codevalancheSessionStore.ts'
import {
  readCodevalanchePersistedAppearanceState,
  updateCodevalancheAppearanceState,
} from '@/lib/ui/codevalancheAppearanceRuntime.ts'
import {
  CodevalancheStudioBootGateProvider,
  useCodevalancheStudioBootGate,
  useCodevalancheStudioBootHold,
} from '@/app/studio/_components/boot/CodevalancheStudioBootGate'
import { Button } from '@/components/ui/button'
import { resolveCodevalancheStudioBootGateLimitMs } from '@/app/studio/_components/boot/codevalancheStudioBootGateModel'
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from '@/lib/localization/bundles/enStudio.ts'
import { readCodevalancheStudioAccountRestoreBridge, useCodevalancheStudioAccountRestoreHold } from '@/app/studio/_components/boot/useCodevalancheStudioAccountRestoreHold'
import {
  readStaticStudioRendererPreferences,
  seedStaticStudioRendererPreferences,
  type StaticStudioPreferenceSubject,
} from './staticStudioRendererPreferences'

const StaticStudioGuestChoice = createContext(false)

export function useStaticStudioGuestChoice(): boolean {
  return useContext(StaticStudioGuestChoice)
}

const useBootLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

/** ThemeProvider must not materialize appearance defaults before this read. */
export function StaticStudioRendererPreferencesGate({ children }: { children: ReactNode }) {
  const { session, authorized, isLoading, sessionGeneration } = useCodevalancheSession()
  const identity = JSON.stringify([sessionGeneration, session?.tenantId, session?.userId])
  const subject = session ? { tenantId: session.tenantId, userId: session.userId } : null
  return <PreferenceBoot key={identity} subject={subject} authorized={authorized} sessionSettled={!isLoading}>{children}</PreferenceBoot>
}

function PreferenceBoot({ children, subject, authorized, sessionSettled }: {
  children: ReactNode; subject: StaticStudioPreferenceSubject | null; authorized: boolean; sessionSettled: boolean
}) {
  const [ready, setReady] = useState(false)
  const [guestChosen, setGuestChosen] = useState(false)
  const restoreHeld = useRef(false)
  const restoreNeedsVerification = useRef(false)
  const [restorePending, setRestorePending] = useState(() => Boolean(readCodevalancheStudioAccountRestoreBridge()?.getState))
  const gateRegister = useRef<ReturnType<typeof useCodevalancheStudioBootGate>['register'] | null>(null)
  const restoreRegister = useMemo(() => ({
    hold(id: string, kind?: 'essential' | 'deferred') { restoreHeld.current = true; setRestorePending(true); gateRegister.current?.hold(id, kind) },
    release(id: string) { restoreHeld.current = false; setRestorePending(false); gateRegister.current?.release(id) },
  }), [])
  const readRestoreBridge = useCallback(() => {
    const bridge = readCodevalancheStudioAccountRestoreBridge()
    if (!bridge?.getState) return bridge
    const observe = (state: unknown) => {
      if (state && typeof state === 'object' && (state as { phase?: unknown }).phase === 'restoring') {
        restoreNeedsVerification.current = true
      }
    }
    return {
      getState: async () => { const answer = await bridge.getState!(); observe(answer.state); return answer },
      onState: bridge.onState ? (listener: (state: unknown) => void) => bridge.onState!((state: unknown) => { observe(state); listener(state) }) : undefined,
    }
  }, [])
  const { restoreSeen, restoreRunning } = useCodevalancheStudioAccountRestoreHold({ register: restoreRegister, readBridge: readRestoreBridge })
  const gate = useCodevalancheStudioBootGate({
    sessionSettled,
    restoreStillRunning: (restoreRunning || restorePending) && !guestChosen,
    limitMs: resolveCodevalancheStudioBootGateLimitMs({ restoring: restoreSeen || restorePending }),
  })
  gateRegister.current = gate.register
  // Taken before any passive read, and survives until the preference commit.
  useBootLayoutEffect(() => {
    gate.register.hold('studio-static-renderer-preferences', 'essential')
    return () => gate.register.release('studio-static-renderer-preferences')
  }, [gate.register])

  useEffect(() => {
    if (ready) gate.register.release('studio-static-renderer-preferences')
  }, [gate.register, ready])

  useEffect(() => {
    // A failed first session read has no preferences to restore. Let the
    // existing chrome show its ordinary sign-in or session recovery surface.
    if (!ready && !authorized && !restorePending && !restoreRunning && gate.phase !== 'covering') setReady(true)
  }, [authorized, gate.phase, ready, restorePending, restoreRunning])

  return <CodevalancheStudioBootGateProvider register={gate.register}>
    <PreferenceRead subject={subject}
      admitted={!ready && ((!subject && sessionSettled) || (authorized && (guestChosen || (gate.identityAdmitted && !restorePending))))}
      verifySessionFirst={restoreNeedsVerification.current && !guestChosen}
      ignoreRestoreHold={guestChosen} restoreHeld={restoreHeld} onReady={setReady} />
    {ready ? <StaticStudioGuestChoice.Provider value={guestChosen}>{children}</StaticStudioGuestChoice.Provider>
      : ((gate.restoreUnavailable && !guestChosen) || (guestChosen && !authorized && (restorePending || restoreRunning))) ? <StaticRestoreUnavailable onContinueAsGuest={() => setGuestChosen(true)} />
      : <div data-codevalanche-boot-gate="covering" className="codevalanche-boot-gate"
      role="status" aria-live="polite" aria-busy="true">
      <span className="codevalanche-boot-gate__mark" aria-hidden="true" />
      <span className="sr-only">{CODEVALANCHE_STUDIO_MESSAGES_EN['studio.core.loading']}</span>
    </div>}
  </CodevalancheStudioBootGateProvider>
}

function PreferenceRead({ subject, admitted, ignoreRestoreHold, verifySessionFirst, restoreHeld, onReady }: {
  subject: StaticStudioPreferenceSubject | null; admitted: boolean; ignoreRestoreHold: boolean; verifySessionFirst: boolean; restoreHeld: { readonly current: boolean }; onReady: (ready: boolean) => void
}) {
  const releaseBoot = useCodevalancheStudioBootHold('studio-static-preference-read', 'essential')
  const bootstrapFlight = useContext(CodevalancheStudioBootstrapFlightContext)
  const tenantId = subject?.tenantId
  const userId = subject?.userId
  useEffect(() => {
    if (!admitted || (!ignoreRestoreHold && restoreHeld.current)) return
    if (!tenantId || !userId) { onReady(true); releaseBoot(); return }
    const request = beginCodevalancheSessionBoundRequest()
    const controller = new AbortController()
    let active = true
    const mayPublish = () => {
      const snapshot = getCodevalancheSessionSnapshot()
      return active && !controller.signal.aborted && mayCodevalancheSessionBoundRequestPublish(request)
        && snapshot.authorized && snapshot.session?.tenantId === tenantId && snapshot.session?.userId === userId
    }
    void (async () => {
      // The native success frame precedes the canonical session response.
      // Verify the shared session before asking for any account's preferences.
      if (verifySessionFirst) await refreshCodevalancheSession()
      if (!mayPublish()) return
      bootstrapFlight?.prime({
        searchParams: new URLSearchParams(window.location.search),
        subject: { tenantId, userId },
        sessionGeneration: getCodevalancheSessionSnapshot().sessionGeneration,
        parallelReads: true,
      })
      const value = await readStaticStudioRendererPreferences({ signal: controller.signal })
      if (!mayPublish()) return
      // Blocked storage resolves to none, and the renderer keeps exactly its ordinary defaults.
      const storage = windowStorage()
      const soleLocalIdentity = getCodevalancheSessionSnapshot().session?.soleLocalIdentity === true
      if (storage && seedStaticStudioRendererPreferences(value, { tenantId, userId }, storage, soleLocalIdentity)) {
        const persisted = readCodevalanchePersistedAppearanceState(storage)
        updateCodevalancheAppearanceState(() => persisted)
      }
      onReady(true)
      releaseBoot()
    })()
    return () => { active = false; controller.abort() }
  }, [admitted, bootstrapFlight, ignoreRestoreHold, onReady, releaseBoot, restoreHeld, tenantId, userId, verifySessionFirst])
  return null
}


function StaticRestoreUnavailable({ onContinueAsGuest }: { onContinueAsGuest: () => void }) {
  const { mutate } = useCodevalancheSession()
  const [checking, setChecking] = useState(false)
  const text = CODEVALANCHE_STUDIO_MESSAGES_EN
  const checkAgain = () => {
    setChecking(true)
    void Promise.resolve().then(() => mutate()).catch(() => undefined).finally(() => setChecking(false))
  }
  // The bundled copy avoids starting the live localization/appearance runtime
  // before an account's durable preferences have been seeded.
  return <div data-testid="codevalanche-studio-restore-unavailable" role="alert"
    className="flex h-screen flex-col items-center justify-center gap-4 bg-[var(--ui-bg-page)] px-8 text-center">
    <h1 className="text-base font-medium text-[var(--ui-text-primary)]">{text['studio.session.restoreUnavailableTitle']}</h1>
    <p className="max-w-md text-sm text-[var(--ui-text-muted)]">{text['studio.session.restoreUnavailableBodyCheckAgain']}</p>
    <div className="flex items-center gap-3">
      <Button variant="native" size="unstyled" type="button" data-testid="codevalanche-studio-restore-retry"
        disabled={checking} onClick={checkAgain} className="rounded-md border border-[var(--ui-border-subtle)] px-3 py-1.5">
        {text['studio.session.restoreCheckAgain']}
      </Button>
      <Button variant="native" size="unstyled" type="button" data-testid="codevalanche-studio-restore-guest"
        onClick={onContinueAsGuest} className="rounded-md px-3 py-1.5 underline">
        {text['studio.account.continueAsGuest']}
      </Button>
    </div>
  </div>
}

/** The window's storage, or none when the browser refuses it. */
function windowStorage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}
