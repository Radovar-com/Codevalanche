"use client"

import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useCodevalancheAppearance } from "@/lib/ui/codevalancheAppearanceRuntime.ts"
import {
  resolveCodevalancheThemePack,
  setCodevalancheThemePreference,
  updateCodevalancheThemeSeeds,
} from "@/lib/ui/theme-state.ts"
import { cn } from "@/lib/utils"
import {
  findCodevalancheAppearanceControlRow,
  listCodevalancheOnboardingAccents,
  listCodevalancheAppearanceControlRows,
} from "@/app/studio/_components/codevalancheAppearanceSettingsModel.ts"
import { AppearanceModeControl } from "@/app/studio/settings/_components/CodevalancheAppearanceSettingsPanel"

/**
 * "Make it yours": the mode tiles Settings › Appearance draws, and the accent
 * swatches of the pack in use. Both write the one appearance state the
 * Settings page writes, so the choice is live the moment it is made and
 * nothing here keeps a second copy of it.
 *
 * Its own module, loaded when the step arrives: the mode control lives with
 * the Settings panel, and a static import would put that panel on every
 * Studio boot for the few seconds of a first run.
 */
export function CodevalancheOnboardingAppearanceControls() {
  const { state, systemDark, variant, updateState } = useCodevalancheAppearance()
  const modeRow = {
    ...findCodevalancheAppearanceControlRow(listCodevalancheAppearanceControlRows(state, { systemDark, appIconEnabled: false }), "mode"),
    label: studioT("studio.onboarding.appearance.modeLabel"),
  }
  const accent = resolveCodevalancheThemePack(state, variant).seeds.accent
  const presets = listCodevalancheOnboardingAccents(state.codeThemeIds[variant], variant)
  return (
    <div data-testid="codevalanche-onboarding-appearance" className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <p className="text-platform-caption font-semibold text-[var(--codevalanche-onboarding-text-muted)]">
          {studioT("studio.onboarding.appearance.modeLabel")}
        </p>
        <AppearanceModeControl
          row={modeRow}
          state={state}
          systemDark={systemDark}
          onChange={(preference) => updateState((current) => setCodevalancheThemePreference(current, preference))}
        />
      </div>
      <div className="flex flex-col gap-2">
        <p id="codevalanche-onboarding-accent-label" className="text-platform-caption font-semibold text-[var(--codevalanche-onboarding-text-muted)]">
          {studioT("studio.onboarding.appearance.accentLabel")}
        </p>
        <div role="group" aria-labelledby="codevalanche-onboarding-accent-label" className="flex flex-wrap gap-2">
          {presets.map((preset) => {
            const selected = preset.value.toLowerCase() === accent.toLowerCase()
            return (
              <Button
                variant="native"
                size="unstyled"
                key={preset.id}
                type="button"
                title={preset.label}
                aria-label={preset.label}
                aria-pressed={selected}
                data-testid="codevalanche-onboarding-accent"
                data-accent={preset.value}
                onClick={() => updateState((current) => updateCodevalancheThemeSeeds(current, variant, { accent: preset.value }))}
                style={{ backgroundColor: preset.value }}
                className={cn(
                  "size-[var(--cv-control-md)] rounded-full border transition-transform hover:scale-105",
                  selected
                    ? "border-[var(--cv-border-strong)] ring-2 ring-[var(--cv-border-strong)] ring-offset-2 ring-offset-[var(--cv-surface)]"
                    : "border-[var(--cv-border)]",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-onboarding-accent)]",
                )}
              />
            )
          })}
        </div>
      </div>
    </div>
  )
}
