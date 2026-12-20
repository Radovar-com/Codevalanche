"use client"

import { useEffect, useState } from "react"

import { Button } from "@/components/ui/button"
import {
  readCodevalancheDiskCleanupState,
  runCodevalancheDiskCleanupFromSettings,
  type CodevalancheDiskCleanupState,
} from "@/lib/desktop/diskCleanup/codevalancheDiskCleanupClient"
import type { CodevalancheDiskCleanupReport } from "@/lib/desktop/diskCleanup/codevalancheDiskCleanup"
import { formatCodevalancheBytes } from "@/lib/localization/codevalancheDisplayFormat"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"

/**
 * Settings > App Archive > Disk cleanup (feature id `diskCleanup`). A row of
 * the archive card, under Archive after (owner, 17 Oct 2026): its label, one
 * line, the last run, and "Clean up now". The cleanup itself runs on its own; the per-category
 * limits are not shown. Hidden when the signed feed switched the feature off.
 */
export function CodevalancheDiskCleanupSection() {
  const [state, setState] = useState<CodevalancheDiskCleanupState | null>(null)
  const [last, setLast] = useState<CodevalancheDiskCleanupReport | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let live = true
    void readCodevalancheDiskCleanupState().then((next) => {
      if (!live) return
      setState(next)
      if (next.ok && next.enabled) setLast(next.last)
    })
    return () => { live = false }
  }, [])

  if (!state || !state.ok || !state.enabled) return null

  async function cleanNow() {
    setBusy(true)
    setFailed(false)
    const report = await runCodevalancheDiskCleanupFromSettings()
    if (report) setLast(report)
    else setFailed(true)
    setBusy(false)
  }

  const freed = last ? last.categories.reduce((sum, category) => sum + category.removedBytes, 0) : 0
  return (
    <section className="min-w-0 border-b border-[var(--cv-border-subtle)] px-4 py-2 last:border-b-0" aria-label={settingsT("settings.diskCleanup.title")} data-testid="codevalanche-disk-cleanup">
      <div className="flex min-w-0 items-center justify-between gap-4">
        <div className="min-w-0">
          <div className={SETTINGS_ROW_LABEL_CLASS}>{settingsT("settings.diskCleanup.title")}</div>
          <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{settingsT("settings.diskCleanup.description")}</p>
          <p className={SETTINGS_ROW_DESCRIPTION_CLASS} role="status">
            {failed
              ? settingsT("settings.diskCleanup.cleanFailed")
              : last ? settingsT("settings.diskCleanup.lastRun", { bytes: formatCodevalancheBytes(freed) }) : settingsT("settings.diskCleanup.neverRun")}
          </p>
        </div>
        <Button type="button" variant="outline" size="sm" className="shrink-0" disabled={busy} onClick={() => void cleanNow()}>
          {busy ? settingsT("settings.diskCleanup.cleaning") : settingsT("settings.diskCleanup.cleanNow")}
        </Button>
      </div>
    </section>
  )
}
