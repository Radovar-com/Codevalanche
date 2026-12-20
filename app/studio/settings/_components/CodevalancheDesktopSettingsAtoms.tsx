"use client"
import { CARD_SURFACE_CLASS } from "@/lib/ui/surface-styles"
import { LoadingState } from "@/components/ui/screen-states"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"

import { CodevalancheSettingsSurfaceSkeleton } from "@/app/_components/CodevalancheLoadingSkeletons"
import {
  translateCodevalancheSettings as settingsT,
  translateCodevalancheSettingsMessage,
  type CodevalancheSettingsMessage,
} from "@/lib/localization/codevalancheSettingsLocalization";
import type { CodevalancheSettingsTranslationKey } from "@/lib/localization/codevalancheSettingsLocaleKeys";
import type { CodevalancheFailureText } from "@/lib/agent/codevalancheUserFacingFailure"
import type { ReactNode } from "react"

/**
 * #191: what a Settings surface holds for a failure -- a plain sentence, or a
 * worded failure whose sentence is Codevalanche's own and whose machine text
 * (an `Error.message`, a server's words) sits behind Details.
 */
export type CodevalancheSettingsFailureNotice = string | CodevalancheFailureText

/** The sentence alone, for places that cannot hold a disclosure (a tooltip, a one-line status). */
function describeCodevalancheSettingsFailureSentence(failure: CodevalancheSettingsFailureNotice): string {
  return typeof failure === "string" ? failure : failure.sentence
}

/** A failure for the reader: the sentence only. Machine text stays in the logs. */
export function CodevalancheSettingsFailureText(input: { failure: CodevalancheSettingsFailureNotice }) {
  return <>{describeCodevalancheSettingsFailureSentence(input.failure)}</>
}

/**
 * The one message that carries Local AI's OWN text: "Local AI reported: <raw>".
 * R3-9 (lane B4): that raw text used to be the sentence on screen. It is now
 * the content of a "Details" disclosure under a plain sentence the caller
 * chooses, so support can still read it and nobody else has to.
 */
const CODEVALANCHE_SETTINGS_TECHNICAL_FAILURE_KEY = "settings.localModels.technicalFailure" satisfies CodevalancheSettingsTranslationKey
/**
 * #190: the dialog's own technical message ("Message from the app: <Error.message>") is the same
 * kind -- the app's words behind Details, a plain sentence above them.
 */
const CODEVALANCHE_SETTINGS_DIALOG_TECHNICAL_FAILURE_KEY = "settings.dialog.technicalFailure" satisfies CodevalancheSettingsTranslationKey

function isCodevalancheSettingsTechnicalFailure(
  message: CodevalancheSettingsMessage | string | null | undefined,
): message is CodevalancheSettingsMessage {
  return typeof message === "object" && message !== null
    && (message.key === CODEVALANCHE_SETTINGS_TECHNICAL_FAILURE_KEY || message.key === CODEVALANCHE_SETTINGS_DIALOG_TECHNICAL_FAILURE_KEY)
}

/**
 * A Settings message split for a banner that has a sentence line and a Details fold: the plain
 * sentence, and the app's own text when the message is a technical failure.
 */
export function splitCodevalancheSettingsMessageForDetails(
  message: CodevalancheSettingsMessage,
  plainKey: CodevalancheSettingsTranslationKey,
): { sentence: string; detail: string | null } {
  if (!isCodevalancheSettingsTechnicalFailure(message)) return { sentence: translateCodevalancheSettingsMessage(message), detail: null }
  const values = message.values ?? {}
  const technical = values.technical ?? values.error
  return { sentence: settingsT(plainKey), detail: technical === undefined || technical === null ? null : String(technical) }
}

/** The plain sentence alone, for places that cannot hold a disclosure (a tooltip, a dialog line). */
export function describeCodevalancheSettingsMessagePlainly(
  message: CodevalancheSettingsMessage | string,
  plainKey: CodevalancheSettingsTranslationKey = "settings.localModels.issue.generic",
): string {
  if (typeof message === "string") return message
  return isCodevalancheSettingsTechnicalFailure(message)
    ? settingsT(plainKey)
    : translateCodevalancheSettingsMessage(message)
}

/** A Settings message, with any raw technical reason behind "Details" instead of in the sentence. */
export function CodevalancheSettingsMessageText(input: {
  message: CodevalancheSettingsMessage | string
  plainKey?: CodevalancheSettingsTranslationKey
}) {
  if (!isCodevalancheSettingsTechnicalFailure(input.message)) {
    return <>{describeCodevalancheSettingsMessagePlainly(input.message)}</>
  }
  return (
    <>
      <span className="block">{settingsT(input.plainKey ?? "settings.localModels.issue.generic")}</span>
      <details className="mt-1 text-[var(--cv-fg-muted)]" data-testid="settings-technical-details">
        <summary className="cursor-pointer">{settingsT("settings.common.details")}</summary>
        <span className="mt-1 block break-words font-mono">{translateCodevalancheSettingsMessage(input.message)}</span>
      </details>
    </>
  )
}

export function CodevalancheDesktopSettingsStatusBanner(input: { error: ReactNode; errorDetail?: string | null; notice?: string | null; isLoading: boolean }) {
  if (input.isLoading) {
    // Was a spinner beside the words `Loading desktop settings...` in a bordered
    // strip — a banner-shaped answer to a question about a FORM. The surface
    // skeleton draws the strip AND the rows that follow it, so the settled
    // surface lands on top of its own outline.
    return (
      <LoadingState label={settingsT("settings.surface.loadingDesktopSettings")}><CodevalancheSettingsSurfaceSkeleton
        label={settingsT("settings.surface.loadingDesktopSettings")}
      /></LoadingState>
    )
  }
  if (input.error) {
    return (
      <Banner tone="danger">
        <span className="text-[var(--cv-fg)]">{input.error}</span>
        {input.errorDetail ? (
          <details className="mt-1 text-[var(--cv-fg-muted)]" data-testid="settings-error-details">
            <summary className="inline-flex min-h-6 cursor-pointer items-center">{settingsT("settings.common.details")}</summary>
            <span className="mt-1 block whitespace-pre-wrap break-words font-mono">{input.errorDetail}</span>
          </details>
        ) : null}
      </Banner>
    )
  }
  if (!input.notice) return null
  return <Banner tone="info">{input.notice}</Banner>
}

export function CodevalancheDesktopSettingsEmptyState() {
  return (
    <div className={`cv-card p-4 text-sm text-[var(--cv-fg-muted)] ${CARD_SURFACE_CLASS}`}>
      {settingsT("settings.surface.desktopSettingsAreNotLoadedYet")}</div>
  )
}

/**
 * A Settings page that cannot save right now (the app is still connecting,
 * the store answered with an error): the library Banner with the reason and,
 * when the page can ask again, one "Try again". Announced as an alert, as the
 * strips it replaces were.
 */
export function CodevalancheSettingsCannotSaveBanner(input: { reason: ReactNode; onRetry?: (() => void) | null; retryLabel?: string }) {
  return (
    <Banner
      tone="warning"
      actionPlacement="end"
      action={input.onRetry ? (
        <Button type="button" variant="secondary" size="sm" onClick={input.onRetry}>
          {input.retryLabel ?? settingsT("common.tryAgain")}
        </Button>
      ) : undefined}
    >
      {input.reason}
    </Banner>
  )
}
