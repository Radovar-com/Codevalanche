"use client"

import type { ReactNode } from "react"
import { RotateCcw } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import {
  describeCodevalancheAppearanceThemeSelection,
  findCodevalancheAppearanceControlRow,
  listCodevalancheAppearanceThemeCatalog,
  type CodevalancheAppearanceControlRow,
} from "@/app/studio/_components/codevalancheAppearanceSettingsModel.ts"
import { isCodevalancheDesktopWindowMaterialSupported } from "@/lib/desktop/codevalancheDesktopWindowMaterialClient.ts"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_GROUP_TITLE_CLASS } from "@/lib/ui/settings-layout-styles.ts"
import {
  getCodevalancheCodeThemeSeeds,
  isCodevalancheThemeVariantModified,
  resetCodevalancheThemeVariant,
  resolveCodevalancheThemePack,
  setCodevalancheThemeCodeThemeId,
  updateCodevalancheThemeSeeds,
  type CodevalancheThemeState,
  type CodevalancheThemeVariant,
} from "@/lib/ui/theme-state.ts"
import { cn } from "@/lib/utils"
import {
  APPEARANCE_CARD_CLASS,
  APPEARANCE_FOCUS_CLASS,
  AppearanceRow,
} from "./CodevalancheAppearanceRowPrimitives"

function variantLabel(variant: CodevalancheThemeVariant): string {
  return variant === "dark" ? settingsT("settings.appearance.darkTheme") : settingsT("settings.appearance.lightTheme")
}

export function AppearanceThemePackEditor(input: {
  modeRowId: string
  modeControl: ReactNode
  rows: readonly CodevalancheAppearanceControlRow[]
  variant: CodevalancheThemeVariant
  isActive: boolean
  macPlatform: boolean
  state: CodevalancheThemeState
  onStateChange: (mutator: (state: CodevalancheThemeState) => CodevalancheThemeState) => unknown
  renderColorControl: (params: {
    row: CodevalancheAppearanceControlRow
    rowId: "accent" | "surface" | "ink"
    value: string
    defaultValue: string
  }) => ReactNode
  renderContrastControl: (params: {
    row: CodevalancheAppearanceControlRow
    seeds: CodevalancheThemeState["seeds"][CodevalancheThemeVariant]
    defaultContrast: number
  }) => ReactNode
}) {
  const catalog = listCodevalancheAppearanceThemeCatalog(input.state, input.variant)
  const pack = resolveCodevalancheThemePack(input.state, input.variant)
  const seeds = input.state.seeds[input.variant]
  const defaultSeeds = getCodevalancheCodeThemeSeeds(pack.codeThemeId, input.variant)
  const selection = describeCodevalancheAppearanceThemeSelection(input.state, input.variant)
  const modified = isCodevalancheThemeVariantModified(input.state, input.variant)
  const themeRow = findCodevalancheAppearanceControlRow(input.rows, "theme")
  const contrastRow = findCodevalancheAppearanceControlRow(input.rows, "contrast")
  const opaqueWindowsRow = findCodevalancheAppearanceControlRow(input.rows, "opaqueWindows")
  // The translucent sidebar is offered only where the host can apply it. A
  // switch that stays grey on every Mac whose shell refuses the material is a
  // control nobody can use, so it is not drawn there at all.
  const canUseNativeWindowMaterial = input.macPlatform && isCodevalancheDesktopWindowMaterialSupported()
  const resetRow = findCodevalancheAppearanceControlRow(input.rows, "reset")
  const titleLabel = variantLabel(input.variant)

  function selectTheme(codeThemeId: string) {
    input.onStateChange((state) => setCodevalancheThemeCodeThemeId(state, input.variant, codeThemeId))
  }

  return (
    <article
      aria-labelledby={`codevalanche-appearance-pack-${input.variant}`}
      data-appearance-pack={input.variant}
      // No coloured ring on the active pack. The "Active" badge beside the
      // heading already says which one is applied, and a ring would say it a
      // second time in the focus colour.
      className={APPEARANCE_CARD_CLASS}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:py-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 id={`codevalanche-appearance-pack-${input.variant}`} className={SETTINGS_GROUP_TITLE_CLASS}>{titleLabel}</h3>
              {input.isActive ? (
                <span className="rounded-[var(--cv-radius-pill)] bg-[var(--cv-surface-raised)] px-2 py-0 text-platform-caption font-semibold text-[var(--cv-fg-muted)]">
                  {settingsT("settings.appearance.active")}</span>
              ) : null}
              {selection.customised ? (
                <span className="rounded-[var(--cv-radius-pill)] bg-[var(--cv-surface-raised)] px-2 py-0 text-platform-caption font-medium text-[var(--cv-fg-muted)]">
                  {settingsT("settings.appearance.modified")}</span>
              ) : null}
            </div>
          </div>
        </div>
        <div data-appearance-row={input.modeRowId} className="ms-auto w-full max-w-[calc(var(--cv-u)*264)]">
          {input.modeControl}
        </div>
      </div>

      <div className="border-t border-[var(--cv-border-subtle)]">
        <AppearanceRow row={themeRow}>
          {modified ? <Button type="button" variant="ghost" size="icon" data-appearance-pack-reset aria-label={resetRow.label} title={resetRow.label}
            onClick={() => input.onStateChange((state) => resetCodevalancheThemeVariant(state, input.variant))}
            className={cn("size-[var(--cv-control-md)]", APPEARANCE_FOCUS_CLASS)}><RotateCcw className="size-[var(--cv-icon)]" /></Button> : null}
          <Select value={pack.codeThemeId} onValueChange={selectTheme}>
            <SelectTrigger data-appearance-theme-dropdown aria-label={themeRow.label} className="w-[calc(var(--cv-u)*224)] focus:ring-[var(--cv-border-strong)] focus-visible:ring-[var(--cv-border-strong)] focus-visible:border-[var(--cv-border-strong)]"><SelectValue /></SelectTrigger>
            <SelectContent>{catalog.map((entry) => <SelectItem key={entry.id} value={entry.id}>{entry.label}</SelectItem>)}</SelectContent>
          </Select>
        </AppearanceRow>
      </div>

      <div className="border-t border-[var(--cv-border-subtle)]">
        {(["accent", "surface", "ink"] as const).map((rowId) => {
          const row = findCodevalancheAppearanceControlRow(input.rows, rowId)
          return (
            <AppearanceRow key={rowId} row={row}>
              {input.renderColorControl({ row, rowId, value: seeds[rowId], defaultValue: defaultSeeds[rowId] })}
            </AppearanceRow>
          )
        })}
        <AppearanceRow row={contrastRow}>
          {input.renderContrastControl({ row: contrastRow, seeds, defaultContrast: defaultSeeds.contrast })}
        </AppearanceRow>
        {canUseNativeWindowMaterial ? <AppearanceRow row={opaqueWindowsRow}>
          <Switch
            className="focus-visible:ring-[var(--cv-border-strong)]"
            checked={!seeds.opaqueWindows}
            aria-label={opaqueWindowsRow.label}
            onCheckedChange={(checked) => input.onStateChange((state) =>
              updateCodevalancheThemeSeeds(state, input.variant, { opaqueWindows: !checked }),
            )}
          />
        </AppearanceRow> : null}
      </div>

    </article>
  )
}
