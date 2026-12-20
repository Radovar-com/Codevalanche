"use client"

import { useLayoutEffect, useState } from "react"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization"
import {
  applyCodevalancheAppearanceState,
  getCodevalancheAppearanceSnapshot,
  useCodevalancheAppearance,
} from "@/lib/ui/codevalancheAppearanceRuntime"
import {
  listCodevalancheCodeThemes,
  setCodevalancheThemeCodeThemeId,
  type CodevalancheThemeVariant,
} from "@/lib/ui/theme-state"

export function CodevalancheVitrinaAppearanceControls() {
  const { state, systemDark, variant: appVariant } = useCodevalancheAppearance()
  const [mode, setMode] = useState<CodevalancheThemeVariant | null>(null)
  const [palettes, setPalettes] = useState<Partial<Record<CodevalancheThemeVariant, string>>>({})
  const variant = mode ?? appVariant
  const selectedPalette = palettes[variant]
  const theme = selectedPalette ?? state.codeThemeIds[variant]

  useLayoutEffect(() => {
    if (!mode && !selectedPalette) return
    // The standalone document owns its overlays and embedded previews. Project
    // the same tokens on its root without changing the persisted app state.
    const root = document.documentElement
    const previewState = selectedPalette
      ? setCodevalancheThemeCodeThemeId(state, variant, selectedPalette)
      : state
    applyCodevalancheAppearanceState({ state: previewState, systemDark, variant }, root)
    return () => applyCodevalancheAppearanceState(getCodevalancheAppearanceSnapshot(), root)
  }, [mode, selectedPalette, state, systemDark, variant])

  return (
    <div className="flex flex-wrap items-center gap-2">
      <SegmentedControl
        ariaLabel={t("settings.appearance.rows.mode.label")}
        value={variant}
        onValueChange={setMode}
        options={[
          { value: "light", label: t("settings.appearance.modes.light.label") },
          { value: "dark", label: t("settings.appearance.modes.dark.label") },
        ]}
      />
      <Select value={theme} onValueChange={id => setPalettes(current => ({ ...current, [variant]: id }))}>
        <SelectTrigger size="sm" aria-label={t("settings.appearance.rows.theme.label")}><SelectValue /></SelectTrigger>
        <SelectContent>
          {listCodevalancheCodeThemes(variant).map(({ id, label }) => <SelectItem key={id} value={id}>{label}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
  )
}
