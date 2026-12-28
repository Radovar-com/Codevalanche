"use client"

import { useEffect, useState } from "react"

import { Button } from "@/components/ui/button"
import {
  readCleanupOutcome,
  runCleanupOutcome,
  type CleanupReadOutcome,
} from "@/lib/generated/contracts/workspace-routes/cleanup-client"
import type { CleanupReport, StorageFailure } from "@/lib/generated/contracts/workspace-routes/settings-reads"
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
  const [state, setState] = useState<CleanupReadOutcome | null>(null)
  const [last, setLast] = useState<CleanupReport | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<StorageFailure | null>(null)

  useEffect(() => {
    let live = true
    void readCleanupOutcome().then((next) => {
      if (!live) return
      setState(next)
      if (!("kind" in next) && next.enabled) setLast(next.last)
    })
    return () => { live = false }
  }, [])

  if (!state || "kind" in state || !state.enabled) return null

  async function cleanNow() {
    setBusy(true)
    setFailed(null)
    const report = await runCleanupOutcome()
    if ("kind" in report) setFailed(report)
    else setLast(report)
    setBusy(false)
  }

  const freed = last ? last.categories.reduce((sum, category) => sum + category.removedBytes, 0) : 0
  return (
    <section className="min-w-0 border-b border-[var(--cv-border-subtle)] px-4 py-2 last:border-b-0" aria-label={settingsT("settings.diskCleanup.title")} data-testid="codevalanche-disk-cleanup">
      <div className="flex min-w-0 items-center justify-between gap-4">
        <div className="min-w-0">
          <div className={SETTINGS_ROW_LABEL_CLASS}>{settingsT("settings.diskCleanup.title")}</div>
          <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{settingsT("settings.diskCleanup.description")}</p>
          <p className={SETTINGS_ROW_DESCRIPTION_CLASS} role="status" data-cleanup-failure={failed?.kind}>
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
