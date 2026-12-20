"use client"

import { Button } from "@/components/ui/button"
import { readCodevalancheStudioFormattingLocale, translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheDesktopUpdateInstallSnapshot } from "@/lib/desktop/updates/index.ts"

export function CodevalancheDesktopUpdateCountdown(input: { snapshot: CodevalancheDesktopUpdateInstallSnapshot; onLater: () => void }) {
  const { snapshot } = input
  if (snapshot.phase !== "checking" && snapshot.phase !== "countdown") return null
  const time = snapshot.remainingSeconds > 0
    ? new Intl.RelativeTimeFormat(readCodevalancheStudioFormattingLocale(), { numeric: "always" }).format(snapshot.remainingSeconds, "second")
    : ""
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2" data-testid="codevalanche-update-countdown">
      <p role="status" aria-live="polite" className="text-platform-caption text-[var(--cv-fg)]">
        {studioT("studio.core.installAndRestart")}{time ? ` · ${time}` : ""}
      </p>
      <Button variant="secondary" size="sm" type="button" onClick={input.onLater}>
        {studioT("studio.core.later")}
      </Button>
    </div>
  )
}
