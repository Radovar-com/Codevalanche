"use client"

import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { useEffect, useState } from "react"
import { Info, X } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { AnchoredPopover } from "@/components/ui/anchored-popover"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import {
  buildCodevalancheDesktopUpdateRollbackNoticeView,
  dismissCodevalancheDesktopUpdateRollbackNotice,
  parseCodevalancheDesktopUpdateBootFailure,
  readCodevalancheDesktopLastInstallOnce,
  readDismissedCodevalancheDesktopUpdateRollbackNotice,
  type CodevalancheDesktopLastInstall,
  type CodevalancheDesktopUpdateRollbackNoticeView,
} from "@/lib/desktop/updates/codevalancheDesktopUpdateRollbackNotice"
import { readDesktopAnalyticsConsent } from "@/lib/codevalanche/session/codevalancheDesktopAccountAnalytics"
import { isDesktopAccountSignalsEnabled } from "@/lib/codevalanche/session/codevalancheDesktopAccountSignalsClient"
import { resolveCodevalancheFeedbackPlatform } from "../settings/_components/feedback/codevalancheFeedbackSubmit"
import { reportCodevalancheBootFailureOnce } from "./codevalancheStudioBootFailureReport"
import { recordCodevalancheError } from "@/lib/codevalanche/errorReports/codevalancheErrorReports.ts"

// W6 item 3: one report attempt per window (the record is read once per window too).
let bootFailureReportStarted = false

function reportBootFailureWithConsent(lastInstall: CodevalancheDesktopLastInstall | null) {
  // Only a rollback after failed starts is reported; nothing else reads the consent.
  if (bootFailureReportStarted || !lastInstall || !parseCodevalancheDesktopUpdateBootFailure(lastInstall.reason)) return
  bootFailureReportStarted = true
  // Opt-in error report (no-op unless "Help improve the app" is on).
  recordCodevalancheError({ code: "UPDATE_ROLLED_BACK", screen: "updates", step: "install_update" })
  void reportCodevalancheBootFailureOnce({
    lastInstall,
    consent: readDesktopAnalyticsConsent(),
    // A Supabase actor never falls back to Legacy (the feedback panel's rule).
    legacyTransport: !isDesktopAccountSignalsEnabled(),
    origin: process.env.NEXT_PUBLIC_CODEVALANCHE_ACCOUNTS_ORIGIN,
    platform: resolveCodevalancheFeedbackPlatform(typeof navigator === "undefined" ? null : navigator),
  }).catch(() => undefined)
}

/**
 * Update rollback, phase 2: the restored build says the update did not
 * install. Rendered by the sidebar's update notice, above it, until dismissed
 * for that attempt (lib/desktop/updates/codevalancheDesktopUpdateRollbackNotice.ts).
 */
export function CodevalancheStudioSidebarRollbackNotice({ rail = false }: { rail?: boolean } = {}) {
  const [lastInstall, setLastInstall] = useState<CodevalancheDesktopLastInstall | null>(null)
  // Null until read: the dismissal lives in storage, which the server render has not.
  const [dismissedAttemptId, setDismissedAttemptId] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    setDismissedAttemptId(readDismissedCodevalancheDesktopUpdateRollbackNotice())
    void readCodevalancheDesktopLastInstallOnce().then((value) => {
      reportBootFailureWithConsent(value)
      if (active) setLastInstall(value)
    })
    return () => {
      active = false
    }
  }, [])

  const view = dismissedAttemptId === null ? null : buildCodevalancheDesktopUpdateRollbackNoticeView(lastInstall, dismissedAttemptId)
  if (!view) return null

  function dismiss() {
    if (!view) return
    dismissCodevalancheDesktopUpdateRollbackNotice(view.attemptId)
    setDismissedAttemptId(view.attemptId)
  }

  return <CodevalancheStudioRollbackNoticeView view={view} rail={rail} dismiss={dismiss} />
}

export function CodevalancheStudioRollbackNoticeView({ view, rail = false, dismiss }: {
  view: CodevalancheDesktopUpdateRollbackNoticeView
  rail?: boolean
  dismiss: () => void
}) {
  const label = view.manualRecovery
    ? settingsT("settings.cli.failure.restoreFailed", { label: "Codevalanche" })
    : view.bootFailed
    ? studioT("studio.update.rollback.bootFailedNotice", { target: view.targetVersion, restored: view.restoredVersion })
    : studioT("studio.update.rollback.notice", { target: view.targetVersion, restored: view.restoredVersion })
  const notice = (
    <section
      data-testid="codevalanche-sidebar-update-rollback-notice"
      data-attempt-id={view.attemptId}
      data-boot-failed={view.bootFailed ? "true" : undefined}
      role="status"
      aria-live="polite"
      className="mx-1 mb-1 rounded-xl border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-2 py-2 text-[var(--cv-fg)] shadow-sm"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Info className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-info)]" aria-hidden />
        <p className="min-w-0 flex-1 break-words text-platform-caption">
          {label}
        </p>
        <Button variant="native" size="unstyled"
          type="button"
          onClick={dismiss}
          aria-label={studioT("studio.core.dismiss")}
          title={studioT("studio.core.dismiss")}
          className="shrink-0 rounded-md p-1 text-[var(--cv-fg-muted)] transition ui-hover-surface"
        >
          <X className="size-[var(--cv-icon)]" aria-hidden />
        </Button>
      </div>
    </section>
  )
  if (!rail) return notice
  return <AnchoredPopover label={label} content={notice} openOnHover={false} side="right" align="end">
    <Button variant="ghost" size="icon-composer" type="button" title={label} aria-label={label}>
      <Info className="size-[var(--cv-icon)]" aria-hidden />
    </Button>
  </AnchoredPopover>
}
