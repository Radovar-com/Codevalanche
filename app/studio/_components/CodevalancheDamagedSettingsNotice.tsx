"use client"

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react"

import { Warning } from "@/components/ui/icons"
import { CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT } from "./codevalancheStudioNavigationEvents"
import { Button } from "@/components/ui/button"
import { Banner } from "@/components/ui/banner"
import { readSettingsReadFailure } from "@/lib/desktop/settings"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import {
  fetchCodevalancheDesktopSettings,
  readObservedCodevalancheDesktopSettingsFileDamage,
  restoreCodevalancheDesktopDamagedSettings,
  subscribeToCodevalancheDesktopSettingsFileDamage,
  type CodevalancheDesktopSettingsClientResult,
} from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"

/** Full recovery details belong in Settings, alongside the affected preferences. */
export type CodevalancheDamagedSettingsNoticeState = "idle" | "restoring" | "failed" | "restored"

export function CodevalancheDamagedSettingsNoticeView(input: {
  readonly state: CodevalancheDamagedSettingsNoticeState
  readonly onRestore: () => void
  /** The kept copy's file name, once restored. */
  readonly backupFileName?: string | null
  readonly onDismiss?: () => void
  readonly standalone?: boolean
}) {
  useCodevalancheLocalization()
  const restoring = input.state === "restoring"
  if (input.state === "restored") {
    return (
      <Banner
        tone="success"
        data-testid="codevalanche-damaged-settings-restored"
        className="max-h-[40dvh] shrink-0 overflow-y-auto"
        actionPlacement="end"
        action={input.onDismiss ? <Button variant="outline" size="sm" type="button" onClick={input.onDismiss}>{settingsT("common.close")}</Button> : null}
      >
        <span className="min-w-0 flex-1">
          {settingsT("settings.damagedFile.restored", { fileName: input.backupFileName ?? "settings.json" })}
        </span>
      </Banner>
    )
  }
  const restore = (
    <Button variant="outline" size="sm" type="button" disabled={restoring} aria-busy={restoring || undefined} onClick={input.onRestore}>
      {restoring ? settingsT("settings.damagedFile.restoring") : settingsT("settings.common.restoreDefaults")}
    </Button>
  )
  return (
    <Banner
      tone={input.state === "failed" ? "danger" : "warning"}
      title={settingsT("settings.damagedFile.title")}
      data-testid="codevalanche-damaged-settings-notice"
      className="max-h-[40dvh] shrink-0 overflow-y-auto"
      actionPlacement="end"
      action={input.standalone && !restoring ? <RetrySettingsRead>{restore}</RetrySettingsRead> : restore}
    >
      <div className="min-w-0 flex-1">
        <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
          {settingsT("settings.damagedFile.body")} {settingsT("settings.damagedFile.keepsCopy")}
        </p>
        {input.state === "failed" ? (
          <p className="mt-1 text-platform-caption text-[var(--cv-danger)]">
            {settingsT("settings.damagedFile.restoreFailed")}
          </p>
        ) : null}
      </div>
    </Banner>
  )
}

/** One restore at a time, and the app told about it the way every save is. */
export function useCodevalancheDamagedSettingsRestore(
  onRestored?: (result: CodevalancheDesktopSettingsClientResult) => void,
  scope?: string | null,
  receiptStillValid = true,
) {
  const [state, setState] = useState<CodevalancheDamagedSettingsNoticeState>("idle")
  const [backupFileName, setBackupFileName] = useState<string | null>(null)
  const pending = useRef<symbol | null>(null)
  useEffect(() => {
    setState("idle")
    setBackupFileName(null)
    return () => { pending.current = null }
  }, [scope])
  useEffect(() => {
    if (state === "restored" && !receiptStillValid) setState("idle")
  }, [state, receiptStillValid])
  const restore = () => {
    if (pending.current) return
    const request = Symbol()
    pending.current = request
    setState("restoring")
    void restoreCodevalancheDesktopDamagedSettings().then((result) => {
      if (pending.current !== request) return
      pending.current = null
      if (!result.ok) {
        // A refusal can mean a different file is now current. Read its state
        // through the normal Settings refresh instead of offering another reset.
        setState("failed")
        if (result.loadState !== "invalid_file") {
          window.dispatchEvent(new Event("codevalanche-desktop-settings-changed"))
        }
        return
      }
      setBackupFileName(result.backupFileName ?? null)
      setState("restored")
      onRestored?.(result)
      // Every reader (model picker, onboarding, providers) re-reads on this.
      window.dispatchEvent(new Event("codevalanche-desktop-settings-changed"))
    })
  }
  return { state, restore, backupFileName, dismiss: () => setState("idle") }
}

function currentIssue() {
  return readObservedCodevalancheDesktopSettingsFileDamage() ? "damaged" : readSettingsReadFailure()
}

/** Reuse the startup read. Never offer a reset directly in a conversation. */
export function CodevalancheDamagedSettingsBanner({ standalone = false }: { standalone?: boolean }) {
  const issue = useSyncExternalStore(subscribeToCodevalancheDesktopSettingsFileDamage, currentIssue, () => null)
  if (standalone && (!issue || issue === "damaged")) return <StandaloneRecovery damaged={!!issue} />
  return issue ? <StartupNotice issue={issue} /> : null
}

function RetrySettingsRead({ children }: { children?: ReactNode }) {
  const [pending, setPending] = useState(false)
  async function retry() {
    if (pending) return
    setPending(true)
    try {
      const result = await fetchCodevalancheDesktopSettings(undefined, { attempts: 1 })
      if (result.ok) window.dispatchEvent(new Event("codevalanche-desktop-settings-changed"))
    } finally {
      setPending(false)
    }
  }
  return <>
    <Button type="button" size="sm" variant="link" aria-busy={pending} onClick={retry}>
      {pending ? settingsT("common.loading") : settingsT("common.retry")}
    </Button>
    {!pending && children}
  </>
}

function StartupNotice({ issue }: { issue: NonNullable<ReturnType<typeof currentIssue>> }) {
  // The system language may finish loading after the first failed read.
  useCodevalancheLocalization()
  const title = issue === "unsupported" ? settingsT("settings.localModels.modelSettings.unsupportedSaved")
    : issue === "unavailable" ? settingsT("settings.dialog.couldNotLoadDesktopSettings")
    : settingsT("settings.damagedFile.title")
  return (
    <div role="status" data-testid="codevalanche-settings-startup-notice" className="flex shrink-0 items-center justify-center gap-2 border-t border-[var(--cv-border-subtle)] px-3 text-platform-caption">
      <Warning aria-hidden="true" className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-warning)]" />
      <span className="min-w-0 py-1">{title}</span>
      <RetrySettingsRead>
        {issue === "damaged" ? <Button type="button" size="sm" variant="link" data-testid="codevalanche-settings-recovery-open"
          onClick={() => window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT, { detail: { section: "providers" } }))}>
          {settingsT("settings.plugins.openSettings")}
        </Button> : null}
      </RetrySettingsRead>
    </div>
  )
}

// Generic pages have no Studio Settings listener.
function StandaloneRecovery({ damaged }: { damaged: boolean }) {
  const { state, restore, backupFileName, dismiss } = useCodevalancheDamagedSettingsRestore(undefined, undefined, !damaged)
  if (!damaged && state !== "restored") return null
  return <CodevalancheDamagedSettingsNoticeView standalone state={state} onRestore={restore}
    backupFileName={backupFileName} onDismiss={dismiss} />
}
