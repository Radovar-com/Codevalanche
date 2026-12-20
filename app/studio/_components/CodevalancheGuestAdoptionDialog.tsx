"use client"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { Spinner } from "@/app/_components/Spinner"
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { isCodevalancheRealAccountSession } from "@/lib/codevalanche/session/codevalancheAccountSession.ts"
import type { CodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession.ts"
import { PLATFORM_FOCUS_RING_INSET_CLASS, PLATFORM_TRANSITION_COLORS_CLASS } from "@/lib/ui/interaction-styles"
import { cn } from "@/lib/utils"

import {
  createCodevalancheGuestAdoptionEnvironment,
  fetchCodevalancheGuestAdoptionSummary,
  readCodevalancheGuestAdoptionPolicy,
  requestCodevalancheGuestAdoption,
  requestCodevalancheGuestLedgerRecovery,
  resolveCodevalancheGuestAdoptionAutoAction,
  writeCodevalancheGuestAdoptionPolicy,
  type CodevalancheGuestAdoptionEnvironment,
  type CodevalancheGuestAdoptionFailure,
  type CodevalancheGuestAdoptionSummary,
} from "./codevalancheGuestAdoptionModel"

/**
 * "Bring your Guest projects into this account" (SPEC-PROFILES 2.5).
 *
 * One controller for the whole Studio: the dialog that opens by itself after
 * a real-account sign-in, and the sidebar row that reopens it later, must
 * agree on the same counts and the same open state, so both read one
 * context. The provider lives in the layout chrome, above the shell, because
 * the shell renders the sidebar in three different layouts and the offer has
 * to fire exactly once regardless of which one is on screen.
 *
 * ONCE PER SIGN-IN, IN MEMORY. The mark is a ref keyed on the session's
 * identity, never localStorage: the desktop shell serves the Studio from a
 * random loopback origin on every boot, so anything stored there is gone
 * before the next launch anyway, and a mark that survived would hide a
 * genuinely new offer (a project created in Guest after the first refusal).
 */

export type CodevalancheGuestAdoptionController = {
  readonly summary: CodevalancheGuestAdoptionSummary | null
  /** Projects still sitting in Guest while a real account is signed in; 0 otherwise. */
  readonly pendingWorkspaceCount: number
  readonly pendingHistoryCount: number
  readonly isRecoveringHistory: boolean
  readonly retryHistory: () => Promise<void>
  readonly email: string
  readonly isOpen: boolean
  readonly isMoving: boolean
  readonly failure: CodevalancheGuestAdoptionFailure | null
  readonly open: () => void
  readonly close: () => void
  readonly move: (remember: boolean) => Promise<void>
  readonly keepSeparate: (remember: boolean) => Promise<void>
}

const CodevalancheGuestAdoptionContext = createContext<CodevalancheGuestAdoptionController | null>(null)

function useCodevalancheGuestAdoptionController(): CodevalancheGuestAdoptionController | null {
  return useContext(CodevalancheGuestAdoptionContext)
}

function useCodevalancheGuestAdoption(
  session: CodevalancheSession | null,
  environment?: CodevalancheGuestAdoptionEnvironment,
  /**
   * THE COMMITTED SESSION GENERATION, from the one session lifecycle (box 5).
   *
   * This surface used to count its own visits, which is one of the five private
   * generation counters the plan asks to collapse: each of them can disagree
   * about when the identity actually changed, and none of them is the number the
   * session itself moved. The chrome passes the shared one. It is optional only
   * because this hook is also mounted standalone — by its own suite, and by the
   * settings route — where no session lifecycle is running and the local
   * derivation below is the only thing there is.
   */
  sessionGeneration?: number,
): CodevalancheGuestAdoptionController {
  const [defaultEnvironment] = useState(() => environment ?? createCodevalancheGuestAdoptionEnvironment())
  const runtime = environment ?? defaultEnvironment
  const [summary, setSummary] = useState<CodevalancheGuestAdoptionSummary | null>(null)
  const [isOpen, setIsOpen] = useState(false)
  const [isMoving, setIsMoving] = useState(false)
  const [failure, setFailure] = useState<CodevalancheGuestAdoptionFailure | null>(null)
  const offeredIdentityRef = useRef<string | null>(null)
  const recoveryAttemptedIdentities = useRef(new Set<string>())
  const [historyRecovery, setHistoryRecovery] = useState({ identity: "", epoch: 0, pending: 0, busy: false })
  const recoveryOperationRef = useRef<object | null>(null)
  const mountedRef = useRef(true)
  useLayoutEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; recoveryOperationRef.current = null } }, [])
  // The session object is replaced on every background re-read (window
  // focus, native state frames); only its identity decides anything here.
  const sessionRef = useRef(session)
  const identity = session ? `${session.tenantId}:${session.userId}` : null
  const realAccount = session ? isCodevalancheRealAccountSession(session) : false
  const identityVisitRef = useRef({ identity, realAccount, epoch: 0 })
  // Only committed visits revoke an operation. A render that later suspends or
  // is abandoned must not invalidate the account that remains on screen.
  // Layout timing fences a committed A -> B -> A before async completions run.
  useLayoutEffect(() => {
    sessionRef.current = session
    if (
      identityVisitRef.current.identity !== identity
      || identityVisitRef.current.realAccount !== realAccount
      // The shared generation moved: the session itself was committed again,
      // which is authoritative even when it named the same identity (A -> B -> A).
      || (sessionGeneration !== undefined && identityVisitRef.current.epoch !== sessionGeneration)
    ) {
      identityVisitRef.current = {
        identity,
        realAccount,
        epoch: sessionGeneration ?? identityVisitRef.current.epoch + 1,
      }
      recoveryOperationRef.current = null
    }
  }, [session, identity, realAccount, sessionGeneration])
  const performHistoryRecovery = useCallback(async (expectedIdentity: string): Promise<boolean> => {
    const session = sessionRef.current
    if (!session || `${session.tenantId}:${session.userId}` !== expectedIdentity || !isCodevalancheRealAccountSession(session)) return false
    const epoch = identityVisitRef.current.epoch
    const operation = {}
    recoveryOperationRef.current = operation
    setHistoryRecovery(previous => ({ ...previous, identity: expectedIdentity, epoch, busy: true }))
    const recovery = await requestCodevalancheGuestLedgerRecovery(runtime.fetchImpl)
    const current = sessionRef.current
    if (!mountedRef.current || identityVisitRef.current.epoch !== epoch || recoveryOperationRef.current !== operation || !current
      || `${current.tenantId}:${current.userId}` !== expectedIdentity || !isCodevalancheRealAccountSession(current)) return false
    setHistoryRecovery(previous => ({ identity: expectedIdentity, epoch, pending: recovery.ok ? recovery.pending.length : previous.pending, busy: false }))
    if (recovery.ok && recovery.recovered.length > 0) {
      runtime.reload()
      return true
    }
    return false
  }, [runtime])
  const retryHistory = useCallback(async () => {
    if (!identity || historyRecovery.identity !== identity || historyRecovery.epoch !== identityVisitRef.current.epoch || historyRecovery.busy || historyRecovery.pending === 0) return
    await performHistoryRecovery(identity)
  }, [identity, historyRecovery, performHistoryRecovery])
  useEffect(() => {
    if (!identity || !realAccount) {
      setSummary(null)
      setIsOpen(false)
      return
    }
    let cancelled = false
    void (async () => {
      const next = await fetchCodevalancheGuestAdoptionSummary(runtime.fetchImpl)
      if (cancelled) return
      setSummary(next)
      setHistoryRecovery(previous => ({ identity, epoch: identityVisitRef.current.epoch, pending: next?.pendingLedgerRecoveryCount ?? 0, busy: previous.identity === identity && previous.epoch === identityVisitRef.current.epoch && previous.busy }))
      // This resumes a previously accepted move, independently of the preference
      // for new Guest projects. Failures remain visible with a pending-only retry.
      if ((next?.pendingLedgerRecoveryCount ?? 0) > 0 && !recoveryAttemptedIdentities.current.has(identity)) {
        recoveryAttemptedIdentities.current.add(identity)
        if (await performHistoryRecovery(identity)) return
        if (cancelled) return
      }
      if (!next?.offered || offeredIdentityRef.current === identity) return
      const policy = await readCodevalancheGuestAdoptionPolicy(runtime.fetchImpl)
      if (cancelled) return
      offeredIdentityRef.current = identity
      const action = resolveCodevalancheGuestAdoptionAutoAction({
        session: sessionRef.current,
        summary: next,
        policy,
        alreadyOffered: false,
      })
      if (action === "open") {
        setFailure(null)
        setIsOpen(true)
        return
      }
      if (action !== "adopt") return
      // "always": the move the user already asked for on this device. A
      // failure is not swallowed into silence; the dialog opens with it.
      setIsMoving(true)
      const outcome = await requestCodevalancheGuestAdoption(runtime.fetchImpl)
      if (cancelled) return
      if (outcome.ok) {
        runtime.reload()
        return
      }
      setIsMoving(false)
      setFailure(outcome.failure)
      setIsOpen(true)
    })()
    return () => {
      cancelled = true
    }
    // `sessionGeneration` IS a dependency (review finding 1). The visit epoch
    // above moves when the shared lifecycle commits again — including when the
    // shell ANNOUNCES a sign-out and the identity then comes back unchanged —
    // and that bump correctly strips publication authority from whatever this
    // surface had in flight. Without re-running here, the state left behind
    // (`historyRecovery`) still carried the previous epoch, so a pending history
    // transfer either vanished from the sidebar or kept a permanently disabled
    // Retry: the refusal was right and the reader was stranded. Re-reading the
    // summary for the new generation costs one small GET, and it cannot start a
    // second automatic recovery because `recoveryAttemptedIdentities` still
    // holds this identity.
  }, [identity, realAccount, runtime, performHistoryRecovery, sessionGeneration])

  const open = useCallback(() => {
    setFailure(null)
    setIsOpen(true)
  }, [])
  const close = useCallback(() => setIsOpen(false), [])

  const move = useCallback(async (remember: boolean) => {
    setIsMoving(true)
    setFailure(null)
    const outcome = await requestCodevalancheGuestAdoption(runtime.fetchImpl)
    if (!outcome.ok) {
      setIsMoving(false)
      setFailure(outcome.failure)
      return
    }
    // The projects have moved; a policy write that fails must not stop the
    // reload that shows them, so it is best effort here.
    if (remember) await writeCodevalancheGuestAdoptionPolicy("always", runtime.fetchImpl).catch(() => false)
    runtime.reload()
  }, [runtime])

  const keepSeparate = useCallback(async (remember: boolean) => {
    setIsOpen(false)
    if (remember) await writeCodevalancheGuestAdoptionPolicy("never", runtime.fetchImpl).catch(() => false)
  }, [runtime])

  return useMemo(() => ({
    summary,
    pendingWorkspaceCount: realAccount && summary?.offered ? summary.workspaceCount : 0,
    pendingHistoryCount: realAccount && historyRecovery.identity === identity && historyRecovery.epoch === identityVisitRef.current.epoch ? historyRecovery.pending : 0,
    isRecoveringHistory: historyRecovery.identity === identity && historyRecovery.epoch === identityVisitRef.current.epoch && historyRecovery.busy,
    retryHistory,
    email: session?.email?.trim() || "",
    isOpen,
    isMoving,
    failure,
    open,
    close,
    move,
    keepSeparate,
  }), [summary, realAccount, session?.email, isOpen, isMoving, failure, open, close, move, keepSeparate, historyRecovery, identity, retryHistory])
}

export function CodevalancheGuestAdoptionProvider(input: {
  readonly session: CodevalancheSession | null
  readonly environment?: CodevalancheGuestAdoptionEnvironment
  /** The committed session generation from the chrome's own session read. */
  readonly sessionGeneration?: number
  readonly children: ReactNode
}) {
  const controller = useCodevalancheGuestAdoption(input.session, input.environment, input.sessionGeneration)
  return (
    <CodevalancheGuestAdoptionContext.Provider value={controller}>
      {input.children}
      <CodevalancheGuestAdoptionDialog controller={controller} />
    </CodevalancheGuestAdoptionContext.Provider>
  )
}

export function CodevalancheGuestAdoptionDialog(input: { readonly controller: CodevalancheGuestAdoptionController }) {
  const { controller } = input
  const [remember, setRemember] = useState(false)
  const projects = controller.summary?.workspaceCount ?? 0
  const conversations = controller.summary?.conversationCount ?? 0

  return (
    <Dialog
      open={controller.isOpen}
      onOpenChange={(open) => {
        // Escape/overlay must not dismiss a move that is running.
        if (open || controller.isMoving) return
        controller.close()
      }}
    >
      <DialogContent closeLabel={studioT("studio.core.close")} className="sm:max-w-[calc(var(--cv-u)*448)]" data-testid="guest-adoption-dialog">
        <DialogHeader>
          <DialogTitle>{studioT("studio.account.adoption.title")}</DialogTitle>
          <DialogDescription>
            {studioT("studio.account.adoption.body", { projects, conversations, email: controller.email })}
          </DialogDescription>
        </DialogHeader>
        <label className="flex items-start gap-2 text-platform-caption text-[var(--cv-fg-secondary)]">
          <span className="flex h-[1lh] shrink-0 items-center">
            <Checkbox
              data-testid="guest-adoption-remember"
              checked={remember}
              disabled={controller.isMoving}
              onChange={(event) => setRemember(event.currentTarget.checked)}
            />
          </span>
          <span>{studioT("studio.account.adoption.rememberOnDevice")}</span>
        </label>
        {controller.failure ? (
          <p role="alert" data-testid="guest-adoption-error" className="text-platform-body-md text-[var(--cv-danger)]">
            {studioT(controller.failure)}
          </p>
        ) : null}
        <DialogFooter>
          <Button
            variant="secondary"
            data-testid="guest-adoption-keep"
            disabled={controller.isMoving}
            onClick={() => void controller.keepSeparate(remember)}
          >
            {studioT("studio.account.adoption.keepSeparate")}
          </Button>
          <Button
            data-testid="guest-adoption-move"
            disabled={controller.isMoving}
            onClick={() => void controller.move(remember)}
          >
            {controller.isMoving ? (
              <span className="inline-flex items-center gap-2">
                <Spinner />
                {studioT("studio.account.adoption.moving")}
              </span>
            ) : (
              studioT("studio.account.adoption.move", { count: projects })
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * The discreet row under the sidebar's Projects list. Same idiom as the
 * list's own "Show more" row (muted, row height, inset focus ring), and gone
 * entirely when Guest has nothing left to move or no real account is on.
 */
export function CodevalancheGuestAdoptionSidebarRow() {
  const controller = useCodevalancheGuestAdoptionController()
  if (!controller || (controller.pendingWorkspaceCount === 0 && controller.pendingHistoryCount === 0)) return null
  return (
    <>
      {controller.pendingHistoryCount > 0 ? (
        <div className="mx-2 my-1 rounded-[var(--ui-radius-sm)] border border-[var(--cv-border-subtle)] p-2 text-platform-caption text-[var(--cv-fg-secondary)]">
          <p role="status" aria-live="polite" data-testid="guest-ledger-recovery-status">
            {studioT("studio.account.adoption.historyPending")}
          </p>
          <Button variant="secondary" data-testid="guest-ledger-recovery-retry" disabled={controller.isRecoveringHistory} onClick={() => void controller.retryHistory()}>
            {studioT(controller.isRecoveringHistory ? "studio.remaining.working" : "studio.core.retry")}
          </Button>
        </div>
      ) : null}
      {controller.pendingWorkspaceCount > 0 ? <Button variant="native" size="unstyled"
      type="button"
      data-testid="sidebar-guest-adoption-row"
      onClick={controller.open}
      className={cn(
        "flex h-[var(--codevalanche-density-row-height)] w-full min-w-0 select-none items-center gap-[var(--codevalanche-density-row-gap)] rounded-[var(--ui-radius-sm)] px-2 text-start text-platform-label text-[var(--cv-fg-muted)] ui-hover-surface",
        PLATFORM_TRANSITION_COLORS_CLASS,
        PLATFORM_FOCUS_RING_INSET_CLASS,
      )}
    >
      <span className="size-[var(--cv-icon)] shrink-0" aria-hidden />
      <span className="truncate">
        {studioT("studio.sidebar.guestPendingCount", { count: controller.pendingWorkspaceCount })}
      </span>
    </Button> : null}
    </>
  )
}
