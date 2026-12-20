"use client"
import { CARD_SURFACE_CLASS } from "@/lib/ui/surface-styles"
import { LoadingState, ErrorState } from "@/components/ui/screen-states"

import { useEffect, useState } from "react"
import { noticesFailureKey } from "./codevalancheSettingsErrors.ts"

import { Button } from "@/components/ui/button"

import { handleCodevalancheStudioExternalLinkClick } from "@/app/studio/_components/codevalancheStudioExternalLinkOpen"
import {
  CODEVALANCHE_PRIVACY_POLICY_URL,
  CODEVALANCHE_TERMS_OF_SERVICE_URL,
} from "@/lib/codevalanche/codevalancheLegalLinks.ts"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_PAGE_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
  SETTINGS_ROW_DESCRIPTION_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from "@/lib/ui/settings-layout-styles"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

const CODEVALANCHE_DESKTOP_THIRD_PARTY_NOTICES_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/third-party-notices")

const ROW_CLASS = "flex items-center justify-between gap-4 px-4 py-3"
const BORDERED_ROW_CLASS = "flex items-center justify-between gap-4 border-b border-[var(--cv-border-subtle)] px-4 py-3"
const ROW_ACTION_CLASS = "inline-flex h-[var(--cv-control-md)] shrink-0 items-center rounded-[var(--cv-radius-control)] border border-[var(--cv-border-strong)] bg-[var(--cv-surface-raised)] px-3 text-platform-caption font-semibold text-[var(--cv-fg-secondary)] ui-hover-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cv-border-strong)]"

/**
 * Settings > About, the legal rows: the third-party notices the installer
 * ships, and the privacy policy and terms on codevalanche.com (the same pages
 * the sign-in screen links).
 */
export function CodevalancheDesktopAboutLegalCard(input: {
  readonly onShowThirdPartyNotices: () => void
}) {
  return (
    <div className={SETTINGS_CARD_CLASS} data-about-legal>
      <div className={BORDERED_ROW_CLASS}>
        <div className="min-w-0">
          <div className={SETTINGS_ROW_LABEL_CLASS}>{settingsT("settings.about.thirdPartyNotices")}</div>
          <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{settingsT("settings.about.thirdPartyNoticesDescription")}</div>
        </div>
        <Button variant="native" size="unstyled"
          type="button"
          data-action="show-third-party-notices"
          onClick={input.onShowThirdPartyNotices}
          className={ROW_ACTION_CLASS}
        >
          {settingsT("settings.about.viewThirdPartyNotices")}</Button>
      </div>
      <CodevalancheDesktopAboutExternalLinkRow
        label={settingsT("settings.about.privacyPolicy")}
        href={CODEVALANCHE_PRIVACY_POLICY_URL}
        bordered
      />
      <CodevalancheDesktopAboutExternalLinkRow
        label={settingsT("settings.about.termsOfService")}
        href={CODEVALANCHE_TERMS_OF_SERVICE_URL}
      />
    </div>
  )
}

/**
 * A page on codevalanche.com, opened in the person's own browser: in the
 * desktop shell through its openExternal (a plain `target="_blank"` does
 * nothing there), in a browser tab as a new tab.
 */
function CodevalancheDesktopAboutExternalLinkRow(input: {
  readonly label: string
  readonly href: string
  readonly bordered?: boolean
}) {
  return (
    <div className={input.bordered ? BORDERED_ROW_CLASS : ROW_CLASS}>
      <div className="min-w-0"><div className={SETTINGS_ROW_LABEL_CLASS}>{input.label}</div></div>
      <a
        href={input.href}
        target="_blank"
        rel="noreferrer noopener"
        data-about-external-link
        onClick={(event) => handleCodevalancheStudioExternalLinkClick(event, input.href)}
        onAuxClick={(event) => handleCodevalancheStudioExternalLinkClick(event, input.href)}
        className={ROW_ACTION_CLASS}
      >
        {settingsT("settings.about.openInBrowser")}</a>
    </div>
  )
}

type CodevalancheDesktopThirdPartyNoticesState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly text: string }
  | { readonly kind: "unavailable"; readonly key: Awaited<ReturnType<typeof noticesFailureKey>> }

/**
 * Settings > About > Third-party notices: the THIRD-PARTY-NOTICES.txt the
 * build installed beside the executable, read in place. It is read only when
 * this view opens; the file is a few MB and nothing else needs it.
 */
export function CodevalancheDesktopAboutThirdPartyNotices(input: {
  readonly onBack: () => void
}) {
  const [retryKey, setRetryKey] = useState(0)
  const [state, setState] = useState<CodevalancheDesktopThirdPartyNoticesState>({ kind: "loading" })
  useEffect(() => {
    let cancelled = false
    void requestCodevalancheRoute(CODEVALANCHE_DESKTOP_THIRD_PARTY_NOTICES_ENDPOINT, { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) {
          const key = await noticesFailureKey(response)
          if (!cancelled) setState({ kind: "unavailable", key })
          return
        }
        const text = await response.text()
        if (!cancelled) setState(text.trim() ? { kind: "ready", text } : { kind: "unavailable", key: "settings.about.thirdPartyNoticesReadFailed" })
      })
      .catch(() => {
        if (!cancelled) setState({ kind: "unavailable", key: "settings.about.thirdPartyNoticesReadFailed" })
      })
    return () => {
      cancelled = true
    }
  }, [retryKey])

  return (
    <section
      className={SETTINGS_PAGE_CLASS}
      aria-labelledby="codevalanche-third-party-notices-title"
      data-testid="codevalanche-desktop-about-third-party-notices"
    >
      <header className="flex items-start gap-3">
        <Button variant="native" size="unstyled"
          type="button"
          data-action="show-about"
          aria-label={settingsT("settings.about.backToAbout")}
          onClick={input.onBack}
          className="mt-1 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2 py-2 text-platform-caption font-medium text-[var(--cv-fg-secondary)] ui-hover-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cv-border-strong)]"
        >
          {settingsT("common.back")}</Button>
        <div className="min-w-0">
          <h2 id="codevalanche-third-party-notices-title" className={SETTINGS_PAGE_TITLE_CLASS}>
            {settingsT("settings.about.thirdPartyNotices")}</h2>
        </div>
      </header>
      {state.kind === "loading" ? (
        <LoadingState label={settingsT("settings.about.loadingThirdPartyNotices")} />
      ) : state.kind === "unavailable" ? (
        <ErrorState message={settingsT(state.key)} retryLabel={settingsT("common.retry")} onRetry={() => setRetryKey(key => key + 1)} />
      ) : (
        <pre
          tabIndex={0}
          data-third-party-notices-text
          className={`cv-card max-h-[var(--cv-size-about-legal-max-h)] overflow-auto whitespace-pre-wrap break-words p-4 font-mono text-platform-caption text-[var(--cv-fg-secondary)] ${CARD_SURFACE_CLASS}`}
        >
          {state.text}</pre>
      )}
    </section>
  )
}
