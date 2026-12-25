"use client"

import { useEffect, useState } from "react"

import { Button } from "@/components/ui/button"
import { Warning } from "@/components/ui/icons"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { CODEVALANCHE_SAFE_RESET_LEFT_STORAGE_KEY, readCodevalancheSafeResetLeft } from "./codevalancheSafeResetLeft.ts"

/** The names shown; a list longer than the bar says no more to the person. */
const SHOWN = 3

/** "Reset completed" was said before the restart: what stayed after all is said here. */
export function CodevalancheSafeResetLeftNotice() {
  useCodevalancheLocalization()
  const [names, setNames] = useState<readonly string[]>([])
  useEffect(() => setNames(readCodevalancheSafeResetLeft()), [])
  if (names.length === 0) return null
  const files = names.slice(0, SHOWN).join(", ") + (names.length > SHOWN ? "…" : "")
  return (
    <div role="status" data-testid="codevalanche-safe-reset-left-notice" className="flex shrink-0 items-center justify-center gap-2 border-t border-[var(--cv-border-subtle)] px-3 text-platform-caption">
      <Warning aria-hidden="true" className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-warning)]" />
      <span className="min-w-0 break-words py-1">{settingsT("settings.restore.leftAfterReset", { files })}</span>
      <Button type="button" size="sm" variant="link" onClick={() => { setNames([]); localStorage.removeItem(CODEVALANCHE_SAFE_RESET_LEFT_STORAGE_KEY) }}>
        {settingsT("common.close")}
      </Button>
    </div>
  )
}
