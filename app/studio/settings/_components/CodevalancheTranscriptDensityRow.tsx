"use client"

import { useId } from "react"
import { Switch } from "@/components/ui/switch"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_CARD_CLASS, SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"
import { setCodevalancheTranscriptDensity, useCodevalancheTranscriptDensity } from "@/lib/ui/codevalancheTranscriptDensityPreference"

/** §5b.3 (5 Dec 2026): Compact by default; "Always expand activity" opens every step group of every turn. */
export function CodevalancheTranscriptDensityRow() {
  const density = useCodevalancheTranscriptDensity()
  const id = useId()
  return <section className={SETTINGS_CARD_CLASS} aria-label={settingsT("settings.transcriptDensity.title")} data-testid="settings-transcript-density">
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <div className="min-w-0">
        <label htmlFor={id} className={`block ${SETTINGS_ROW_LABEL_CLASS}`}>{settingsT("settings.transcriptDensity.title")}</label>
        <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{settingsT("settings.transcriptDensity.description")}</p>
      </div>
      <Switch id={id} checked={density === "expanded"} onCheckedChange={(checked) => setCodevalancheTranscriptDensity(checked ? "expanded" : "compact")} />
    </div>
  </section>
}
