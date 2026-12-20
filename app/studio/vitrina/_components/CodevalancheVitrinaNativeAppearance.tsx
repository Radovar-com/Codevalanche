"use client"

import { useState } from "react"

import {
  findCodevalancheAppearanceControlRow,
  listCodevalancheAppearanceColorPresets,
  listCodevalancheAppearanceControlRows,
} from "@/app/studio/_components/codevalancheAppearanceSettingsModel"
import { AppearanceColorControl, AppearanceModeControl } from "@/app/studio/settings/_components/CodevalancheAppearanceSettingsPanel"
import { Card, CardTitle } from "@/components/ui/card"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import { DEFAULT_CODEVALANCHE_THEME_STATE, setCodevalancheThemePreference } from "@/lib/ui/theme-state"

const rows = listCodevalancheAppearanceControlRows(DEFAULT_CODEVALANCHE_THEME_STATE)
const modeRow = findCodevalancheAppearanceControlRow(rows, "mode")
const accentRow = findCodevalancheAppearanceControlRow(rows, "accent")
const defaultAccent = DEFAULT_CODEVALANCHE_THEME_STATE.seeds.light.accent
const accentPresets = listCodevalancheAppearanceColorPresets("accent", "light")
const exampleClass = "grid min-w-0 content-start gap-3 scroll-mt-[var(--vitrina-anchor-inset,var(--cv-control-lg))] target:ring-1 target:ring-[var(--cv-border)]"

export function CodevalancheVitrinaNativeAppearance() {
  const { translator } = useCodevalancheLocalization()
  const [modeState, setModeState] = useState(DEFAULT_CODEVALANCHE_THEME_STATE)
  const [accent, setAccent] = useState(defaultAccent)
  const modeLabel = translator.t("settings.appearance.rows.mode.label")
  const accentLabel = translator.t("settings.appearance.rows.accent.label")

  return <>
    <Card id="native-45" data-vitrina-example="AppearanceModeControl" className={exampleClass}>
      <CardTitle data-vitrina-example-title className="text-platform-label">{modeLabel}</CardTitle>
      <AppearanceModeControl
        row={{ ...modeRow, label: modeLabel }}
        state={modeState}
        systemDark={false}
        onChange={value => setModeState(current => setCodevalancheThemePreference(current, value))}
      />
    </Card>
    <Card id="native-46" data-vitrina-example="AppearanceColorControl" className={exampleClass}>
      <CardTitle data-vitrina-example-title className="text-platform-label">{accentLabel}</CardTitle>
      <AppearanceColorControl
        row={{ ...accentRow, label: accentLabel }}
        value={accent}
        presets={accentPresets}
        onChange={setAccent}
        onReset={accent !== defaultAccent ? () => setAccent(defaultAccent) : undefined}
      />
    </Card>
  </>
}
