"use client"

import { useEffect, useState } from "react"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { describeCodevalancheAccountAuthError } from "@/lib/codevalanche/session/codevalancheAccountAuthErrorMessages"
import { isCodevalancheRealAccountSession } from "@/lib/codevalanche/session/codevalancheAccountSession"
import { useCodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession.ts"
import { requestCodevalancheAccountEntry } from "@/lib/codevalanche/session/codevalancheAccountEntryClient"
import { CodevalancheAccountWorkNotice } from "@/app/studio/_components/CodevalancheAccountWorkNotice"
import { Button } from "@/components/ui/button"
import {
  readCodevalancheStudioAccountRestoreFailure,
  type CodevalancheStudioAccountAuthFrame,
} from "@/app/studio/_components/boot/codevalancheStudioAccountRestoreFailure"

/**
 * A DEFINITIVE RESTORE FAILURE HAS TO LEAVE SOMETHING ON SCREEN.
 *
 * WHAT THE OWNER'S MACHINE ACTUALLY DOES (coordinator's read-only capture of
 * the installed 0.2.7488, 2026-09-14). After the stored account's restore fails
 * definitively — `exchange_invalid`, `transient: false` — the app runs as
 * Guest, the sidebar shows "G Guest", and there is NO statement anywhere that
 * an account session was lost and no way to act on it short of finding the menu
 * and choosing Sign in.
 *
 * WHY THE MODAL DOES NOT COVER IT. `LoginModal` maps `exchange_invalid` to
 * `studio.account.error.rejected` and shows it on the welcome screen, but it
 * returns `null` for anyone who has ever pressed "continue as Guest"
 * (`codevalanche-account-choice`) — which is most people who have used the app
 * offline once. That branch is correct for its own job (a welcome screen that
 * reappears over a Guest session the user chose is a nag); it is the wrong
 * place for a fact about an account the user did NOT choose to leave.
 *
 * WHAT THIS IS. One line in the sidebar's account block, stating the reason in
 * the same words the modal would have used, with the action that repairs it.
 * It is not a dialog: it takes no focus, blocks nothing, and disappears the
 * moment a real account session exists again.
 *
 * WHAT IT DELIBERATELY DOES NOT DO. It does not sign out, does not clear the
 * stored credential, and does not touch the offline grace policy — the shell
 * keeps the credential on a definitive failure on purpose
 * (`account_auth.rs`: "account session restore failed; stored credential
 * kept"), and a definitive `exchange_invalid` is refused grace by
 * `account-offline-policy.cjs` on purpose too. This only says so out loud.
 *
 * It reads the frame the way every other reader of this bridge must: an eager
 * `getState` AND a subscription, because the restore is fired before this
 * document exists and its frame can predate any listener.
 */

type CodevalancheStudioAccountAuthNoticeBridge = {
  readonly getState?: () => Promise<{ ok?: boolean; state?: unknown }>
  readonly onState?: (callback: (state: unknown) => void) => (() => void)
}

export function CodevalancheStudioAccountRestoreNotice(input?: {
  /** Test seam. Production reads `window.codevalancheDesktop.accountAuth`. */
  readonly readBridge?: () => CodevalancheStudioAccountAuthNoticeBridge | null
  readonly onSignIn?: () => void
}) {
  const { session } = useCodevalancheSession()
  const [frame, setFrame] = useState<CodevalancheStudioAccountAuthFrame | null>(null)
  const readBridge = input?.readBridge

  useEffect(() => {
    const bridge = readBridge
      ? readBridge()
      : (window as Window & {
        codevalancheDesktop?: { accountAuth?: CodevalancheStudioAccountAuthNoticeBridge }
      }).codevalancheDesktop?.accountAuth
    if (!bridge?.getState) return
    let live = true
    let receivedEvent = false
    const apply = (state: unknown) => {
      if (live) setFrame((state ?? null) as CodevalancheStudioAccountAuthFrame | null)
    }
    let unsubscribe: (() => void) | undefined
    try {
      unsubscribe = bridge.onState?.((state) => {
        receivedEvent = true
        apply(state)
      })
    } catch { /* An older host keeps the eager read below. */ }
    void bridge.getState().then((result) => {
      // The snapshot was requested before any later subscription event.
      if (!receivedEvent && result?.ok === true) apply(result.state)
    }).catch(() => { /* A refused read is not a failure to report. */ })
    return () => {
      live = false
      unsubscribe?.()
    }
  }, [readBridge])

  const failure = readCodevalancheStudioAccountRestoreFailure(frame)
  // Signed in again: the fact is historical, and a notice about an account the
  // user is currently using would be a lie.
  if (!failure || isCodevalancheRealAccountSession(session)) return null

  return (
    <div
      role="status"
      data-testid="codevalanche-account-restore-notice"
      className="mx-1 mb-1 rounded-[var(--ui-radius-sm)] border border-[var(--cv-border-subtle)] px-2 py-2"
    >
      <p className="text-xs font-medium text-[var(--cv-fg)]">
        {studioT("studio.account.restoreFailedTitle")}
      </p>
      <p className="mt-1 text-xs text-[var(--cv-fg-muted)]">
        {studioT(describeCodevalancheAccountAuthError(failure.errorCode))}
      </p>
      <CodevalancheAccountWorkNotice />
      <Button
        variant="unstyled"
        size="unstyled"
        type="button"
        data-testid="codevalanche-account-restore-notice-action"
        className="mt-1 text-xs font-medium text-[var(--cv-fg)] underline-offset-2 hover:underline"
        onClick={() => {
          if (input?.onSignIn) return input.onSignIn()
          void requestCodevalancheAccountEntry("signin")
        }}
      >
        {studioT("studio.account.restoreFailedAction")}
      </Button>
    </div>
  )
}
