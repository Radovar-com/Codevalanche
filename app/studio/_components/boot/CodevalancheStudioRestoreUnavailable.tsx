"use client"

import { Button } from "@/components/ui/button"
import { useState } from "react"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { refreshCodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession.ts"

/**
 * WHAT A BOOT THAT COULD NOT RE-ESTABLISH THE ACCOUNT SHOWS (plan Lot 1, box 4).
 *
 * The requirement: "a temporary error produces the explained unavailability
 * state; a real revocation refuses access. Do not turn every error into Guest."
 * What the app did instead was reveal the GUEST Studio when the gate's bound
 * passed — the wrong tenant, the wrong workspaces, the account's model
 * preference unapplied — and then swap it out from under the user if the restore
 * eventually landed. The owner's twelve measured boots of 2026-09-11/12 put the
 * restore at 4 530-10 740 ms against a bound that used to be six seconds, so
 * this was not a rare path.
 *
 * GUEST IS A CHOICE HERE, NOT A DEFAULT. The button exists because a user whose
 * network is down should be able to get on with local work; it is a button they
 * press, and pressing it is what makes the app Guest. Nothing on this screen
 * signs anybody in, signs anybody out, or discards a stored credential: the
 * shell's own retry keeps running behind it, and a restore that lands replaces
 * this screen with the account's Studio.
 */
export function CodevalancheStudioRestoreUnavailable(input: {
  /** Called when the user asks for Guest. The chrome owns what that means. */
  readonly onContinueAsGuest?: () => void
}) {
  const [checking, setChecking] = useState(false)

  // Lot G — G3 (RS-08): "Check again", not "Retry". This screen is up only
  // while the shell's own restore is still running (three tries, 20 s apart),
  // and it comes down by itself when that lands. The button re-reads the
  // session, which picks up a restore that landed while the screen was up. It
  // used to call an account `restore` method the shell's bridge does not have,
  // so it never started a new attempt.
  const checkAgain = () => {
    setChecking(true)
    void Promise.resolve()
      .then(() => refreshCodevalancheSession())
      .catch(() => undefined)
      .finally(() => setChecking(false))
  }

  return (
    <div
      data-testid="codevalanche-studio-restore-unavailable"
      role="alert"
      className="flex h-full flex-col items-center justify-center gap-4 px-8 text-center"
    >
      <h1 className="text-base font-medium text-[var(--cv-fg)]">
        {studioT("studio.session.restoreUnavailableTitle")}
      </h1>
      <p className="max-w-md text-sm text-[var(--cv-fg-muted)]">
        {studioT("studio.session.restoreUnavailableBodyCheckAgain")}
      </p>
      <div className="flex items-center gap-3">
        <Button variant="native" size="unstyled"
          type="button"
          data-testid="codevalanche-studio-restore-retry"
          disabled={checking}
          onClick={checkAgain}
          className="rounded-md border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-3 py-2 text-sm text-[var(--cv-fg)] disabled:opacity-60"
        >
          {studioT("studio.session.restoreCheckAgain")}
        </Button>
        {input.onContinueAsGuest ? (
          <Button variant="native" size="unstyled"
            type="button"
            data-testid="codevalanche-studio-restore-guest"
            onClick={input.onContinueAsGuest}
            className="rounded-md px-3 py-2 text-sm text-[var(--cv-fg-muted)] underline"
          >
            {studioT("studio.account.continueAsGuest")}
          </Button>
        ) : null}
      </div>
    </div>
  )
}
