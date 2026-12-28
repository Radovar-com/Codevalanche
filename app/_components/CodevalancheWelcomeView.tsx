"use client"
import { AppleBrand, GitHubBrand, GoogleBrand, Mail } from "@/components/ui/icons"
import { cloneElement, useEffect, useState, type ComponentProps, type KeyboardEvent, type ReactElement, type ReactNode, type RefObject } from "react"
import { AsciiCanvas, useAsciiReducedMotion } from "@/components/ui/ascii-canvas"
import { Button } from "@/components/ui/button"
import { DialogSurface, FullscreenLayer } from "@/components/ui/dialog"
import { Spinner } from "@/app/_components/Spinner"
import { CODEVALANCHE_PRIVACY_POLICY_URL, CODEVALANCHE_TERMS_OF_SERVICE_URL } from "@/lib/codevalanche/codevalancheLegalLinks.ts"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { describeCodevalancheAccountAuthError } from "@/lib/codevalanche/session/codevalancheAccountAuthErrorMessages"
import { CodevalancheFirstRunIntro } from "./CodevalancheFirstRunIntro"
import { hasCodevalancheFirstRunIntroBeenSeen, markCodevalancheFirstRunIntroSeen } from "@/lib/desktop/onboarding/codevalancheFirstRunIntroSeen"
type Props<CancelResult> = {
  studioT: (key: CodevalancheStudioLocaleKey, values?: Readonly<Record<string, string | number>>) => string
  dialogRef?: RefObject<HTMLDivElement | null>; primaryActionRef?: RefObject<HTMLButtonElement | null>
  handleDialogKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void
  showGoogle?: boolean; showApple?: boolean; showGithub?: boolean; showEmail?: boolean; showSignup?: boolean; canSkip?: boolean
  busy?: boolean; isSkipping?: boolean; isWaiting?: boolean; isFinishing?: boolean
  welcomeNotice?: ReactNode; noticeTestId?: string; title?: ReactNode; subtitle?: ReactNode; statusMessage?: ReactNode
  signInFields?: ReactNode; emailFormId?: string; emailLabel?: ReactNode
  startAccountAuth: (mode: "signin" | "signup" | "google" | "apple" | "github") => void | Promise<void>
  skipForNow?: () => void | Promise<void>; cancel?: () => void; canSignup?: boolean
  bridge?: { cancel: () => Promise<CancelResult> }; applyBridgeResult?: (result: CancelResult | undefined) => void
  setLocalError?: (error: CodevalancheStudioLocaleKey | null) => void
  /**
   * The first run's intro may open before the Welcome (the desktop app). It
   * opens once per profile; the browser sign-in never shows it.
   */
  introEligible?: boolean
}
// Accessing the property itself can throw before getItem or setItem runs.
function introStorage(): Storage | null {
  try { return window.localStorage }
  catch { return null }
}
/** Exact EXE welcome presentation, shared with browser auth; controllers own all authority. */
export function CodevalancheWelcomeView<CancelResult>(input: Props<CancelResult>) {
  const { studioT, dialogRef, primaryActionRef, handleDialogKeyDown, showGoogle = false, showApple = false, showGithub = false,
    showEmail = true, showSignup = true, canSkip = false, busy = false, isSkipping = false, isWaiting = false, isFinishing = false,
    welcomeNotice, noticeTestId = "welcome-error", title, subtitle, statusMessage, signInFields, emailFormId, emailLabel,
    startAccountAuth, skipForNow = () => {}, cancel, canSignup = true, bridge, applyBridgeResult = () => {}, setLocalError = () => {}, introEligible = false } = input
  const reducedMotion = useAsciiReducedMotion()
  // Decided after mount: the profile's storage does not exist on the server,
  // and the Welcome must not flash under an intro that is about to cover it.
  const [intro, setIntro] = useState<"deciding" | "open" | "closed">(introEligible ? "deciding" : "closed")
  useEffect(() => {
    if (!introEligible) { setIntro("closed"); return }
    setIntro(hasCodevalancheFirstRunIntroBeenSeen(introStorage()) ? "closed" : "open")
  }, [introEligible])
  const startFromIntro = () => {
    markCodevalancheFirstRunIntroSeen(introStorage())
    setIntro("closed")
    // The Welcome's own first focus ran while the intro covered it.
    window.requestAnimationFrame(() => primaryActionRef?.current?.focus({ preventScroll: true }))
  }
  return (
    <DialogSurface onClose={() => {}} dismissible={false}><FullscreenLayer ref={dialogRef} aria-labelledby="codevalanche-welcome-title" onKeyDown={handleDialogKeyDown}
      data-codevalanche-window-cover=""
      className={`z-[var(--cv-layer-signin-dialog)] flex items-center bg-[var(--ui-bg-page)] ${intro === "closed" ? "flex-col overflow-y-auto px-4 pt-9" : "justify-center overflow-hidden"}`}>
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_30%,var(--codevalanche-accent-soft),transparent_55%)]" />
      {/* The first run's scene (Maintainer, 10 Dec 2026): the avalanche under the
          intro and the Welcome alike, so the hand-over keeps it moving. */}
      <div aria-hidden="true" data-testid="codevalanche-welcome-backdrop" className="pointer-events-none absolute inset-0 opacity-70">
        <AsciiCanvas variant="avalanche" quietZone={false} reducedMotion={reducedMotion} />
      </div>
      {intro === "open" ? <CodevalancheFirstRunIntro studioT={studioT} onStart={startFromIntro} /> : null}
      {intro === "closed" ? <div data-testid="codevalanche-welcome-window" className="cv-first-run-window relative z-10 my-auto flex w-full shrink-0 max-w-[var(--cv-size-dialog-compact)] flex-col items-center rounded-cv-surface border border-[var(--ui-border-subtle)] px-6 py-8 text-center [@media(max-height:740px)]:py-4">
        <CodevalancheWelcomeLogo label={studioT("studio.account.logoLabel")} />
        <h1 id="codevalanche-welcome-title" className="mt-6 [@media(max-height:740px)]:mt-3 text-platform-h1 font-semibold tracking-tight text-[var(--ui-text-primary)]">{title ?? studioT("studio.account.welcomeTitle")}</h1>
        <p className="mt-2 text-platform-body-md text-[var(--ui-text-muted)]">{subtitle ?? studioT("studio.account.welcomeSubtitle")}</p>
        {welcomeNotice ? (
          <div
            role="alert"
            data-testid={noticeTestId}
            className="mt-6 w-full rounded-xl border border-[var(--ui-danger)]/30 bg-[var(--ui-danger)]/10 px-4 py-3 text-sm text-[var(--ui-danger)]"
          >{welcomeNotice}</div>
        ) : null}
        <div className="mt-8 w-full space-y-2 [@media(max-height:740px)]:mt-4">
          {showGoogle ? (
            <Button variant="native" size="unstyled" ref={primaryActionRef} type="button" disabled={busy} onClick={() => void startAccountAuth("google")}
              aria-label={studioT("studio.account.logInWithProvider", { provider: "Google" })} data-testid="welcome-continue-google"
              className="flex h-[var(--cv-control-lg)] w-full items-center justify-center gap-3 rounded-full bg-white px-6 text-platform-body-md font-semibold text-[var(--cv-color-signin-ink)] shadow-[var(--cv-shadow-login-modal-shadow)] transition-[transform,box-shadow] hover:-translate-y-px hover:shadow-[var(--cv-shadow-login-modal-shadow-compact)] disabled:opacity-60 disabled:hover:translate-y-0">
              <GoogleBrand size="lg" /> {studioT("studio.account.continueWithProvider", { provider: "Google" })}
            </Button>
          ) : null}
          {showApple ? (
            <Button variant="native" size="unstyled" ref={showGoogle ? undefined : primaryActionRef} type="button" disabled={busy} onClick={() => void startAccountAuth("apple")}
              aria-label={studioT("studio.account.logInWithProvider", { provider: "Apple" })} data-testid="welcome-continue-apple"
              className="flex h-[var(--cv-control-lg)] w-full items-center justify-center gap-3 rounded-full bg-white px-6 text-platform-body-md font-semibold text-[var(--cv-color-signin-ink)] shadow-[var(--cv-shadow-login-modal-shadow)] transition-[transform,box-shadow] hover:-translate-y-px hover:shadow-[var(--cv-shadow-login-modal-shadow-compact)] disabled:opacity-60 disabled:hover:translate-y-0">
              <AppleBrand size="lg" className="text-[var(--cv-color-signin-ink)]" /> {studioT("studio.account.continueWithProvider", { provider: "Apple" })}
            </Button>
          ) : null}
          {showGoogle || showApple ? (
            <div aria-hidden="true" className="flex items-center gap-4 py-2 text-xs uppercase tracking-wide text-[var(--ui-text-muted)]">
              <span className="h-px flex-1 bg-[var(--ui-border-subtle)]" />
              {studioT("studio.account.or")}
              <span className="h-px flex-1 bg-[var(--ui-border-subtle)]" />
            </div>
          ) : null}
          {signInFields}
          {showEmail ? (
          adaptWelcomeEmailAction(<Button variant="native" size="unstyled" ref={showGoogle || showApple ? undefined : primaryActionRef} type="button" disabled={busy} onClick={() => void startAccountAuth("signin")}
            data-testid="welcome-log-in"
            className="flex h-[var(--cv-control-lg)] w-full items-center justify-center gap-3 rounded-full border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] px-6 text-platform-body-md font-medium text-[var(--ui-text-primary)] transition-colors hover:border-[var(--ui-brand-accent)] hover:bg-[var(--ui-bg-surface-2)] disabled:opacity-60">
            {busy && !isSkipping ? <><Spinner size="lg" /> <span className="ml-1">{studioT("studio.account.completingSignIn")}</span></> : <><Mail size="lg" /> {studioT("studio.account.continueWithProvider", { provider: "Email" })}</>}
          </Button>, emailFormId, emailLabel)
          ) : null}
          {showGithub ? (
            <Button variant="native" size="unstyled" type="button" disabled={busy} onClick={() => void startAccountAuth("github")}
              aria-label={studioT("studio.account.logInWithProvider", { provider: "GitHub" })} data-testid="welcome-continue-github"
              className="flex h-[var(--cv-control-lg)] w-full items-center justify-center gap-3 rounded-full border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] px-6 text-platform-body-md font-medium text-[var(--ui-text-primary)] transition-colors hover:border-[var(--ui-brand-accent)] hover:bg-[var(--ui-bg-surface-2)] disabled:opacity-60">
              <GitHubBrand size="lg" /> {studioT("studio.account.continueWithProvider", { provider: "GitHub" })}
            </Button>
          ) : null}
          {canSkip ? (
            <Button variant="native" size="unstyled" type="button" disabled={isSkipping} onClick={() => void skipForNow()}
              data-testid="welcome-skip-for-now"
              className="flex h-[var(--cv-control-lg)] w-full items-center justify-center rounded-full border border-transparent px-6 text-platform-body-md font-medium text-[var(--ui-text-muted)] transition-colors hover:border-[var(--ui-border-subtle)] hover:text-[var(--ui-text-primary)] disabled:opacity-60">
              {isSkipping ? <><Spinner size="lg" /> <span className="ml-1">{studioT("studio.account.preparingWorkspace")}</span></> : studioT("studio.account.continueAsGuest")}
            </Button>
          ) : null}
        </div>
        {isWaiting || isFinishing ? (
          <p role="status" className="mt-4 text-sm text-[var(--ui-text-muted)]">
            {isSkipping ? studioT("studio.account.preparingLocalWorkspace") : <>
              {statusMessage ?? studioT("studio.account.completeInBrowser")}{" "}
              {adaptWelcomeCancelAction(<Button variant="native" size="unstyled" type="button" data-testid="welcome-cancel-sign-in" onClick={() => void bridge?.cancel().then(applyBridgeResult).catch(() => setLocalError(describeCodevalancheAccountAuthError(undefined)))} className="underline underline-offset-4">{studioT("studio.core.cancel")}</Button>, cancel)}
            </>}
          </p>
        ) : showSignup ? (
          <p role="status" className="mt-4 text-sm text-[var(--ui-text-muted)]">
            {studioT("studio.account.newToCodevalanche")} <Button variant="native" size="unstyled" type="button" disabled={busy} onClick={() => canSignup ? void startAccountAuth("signup") : setLocalError("studio.account.error.accountCreationUnavailable")} data-testid="welcome-create-account" className="cv-text-target font-semibold text-[var(--ui-brand-accent)] underline-offset-4 hover:underline disabled:opacity-60">{studioT("studio.core.createAccount")}</Button>
          </p>
        ) : null}
      </div> : null}
      <footer className={`z-10 text-center text-xs text-[var(--ui-text-muted)] ${intro === "closed" ? "relative mt-4 shrink-0 pb-4" : "absolute inset-x-0 bottom-0 pb-6"}`}>
        <p>
          {studioT("studio.account.legalAgreement")}{" "}
          <a href={CODEVALANCHE_TERMS_OF_SERVICE_URL} target="_blank" rel="noreferrer noopener" className="underline underline-offset-2 hover:text-[var(--ui-text-primary)]">{studioT("studio.account.termsOfService")}</a>
          {" "}{studioT("studio.account.legalAnd")}{" "}
          <a href={CODEVALANCHE_PRIVACY_POLICY_URL} target="_blank" rel="noreferrer noopener" className="underline underline-offset-2 hover:text-[var(--ui-text-primary)]">{studioT("studio.account.privacyPolicy")}</a>
        </p>
        <p className="mt-2 opacity-80">
          © {new Date().getFullYear()} <span aria-hidden="true" className="mx-2 inline-block h-[var(--cv-size-status-dot)] w-[var(--cv-size-status-dot)] rounded-full bg-current align-middle" /> {studioT("studio.account.poweredBy")}{" "}
          <a href="https://radovar.com" target="_blank" rel="noreferrer noopener" className="underline underline-offset-2 hover:text-[var(--ui-text-primary)]">Radovar</a>
        </p>
      </footer>
    </FullscreenLayer></DialogSurface>
  )
}
type WelcomeAction = ReactElement<ComponentProps<typeof Button>>
function adaptWelcomeEmailAction(action: WelcomeAction, form?: string, label?: ReactNode) { return form ? cloneElement(action, { type: "submit", form, onClick: undefined }, label ?? action.props.children) : action }
function adaptWelcomeCancelAction(action: WelcomeAction, cancel?: () => void) { return cancel ? cloneElement(action, { onClick: cancel }) : action }
// The generated default app tile and the original provider glyphs, without replacement artwork.
function CodevalancheWelcomeLogo({ label }: { label: string }) {
  return <img src="/app-icons/codevalanche-app-icon-default.svg" alt={label} width={72} height={72} className="h-[var(--cv-size-signin-mark)] w-[var(--cv-size-signin-mark)]" />
}
