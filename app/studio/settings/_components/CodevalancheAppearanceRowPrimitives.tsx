"use client"

import { useSyncExternalStore, type ReactNode } from "react"
import { RotateCcw } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { Switch } from "@/components/ui/switch"
import {
  readCodevalancheStudioNewBarEnabled,
  readCodevalancheStudioNewBarServerSnapshot,
  subscribeCodevalancheStudioProjectTabs,
  writeCodevalancheStudioNewBarEnabled,
} from "@/app/studio/_components/codevalancheStudioProjectTabsStore.ts"
import {
  CODEVALANCHE_SCREEN_READER_LEVELS,
  CODEVALANCHE_SCREEN_READER_LEVEL_DEFAULT,
  useCodevalancheScreenReaderLevel,
  writeCodevalancheScreenReaderLevel,
  type CodevalancheScreenReaderLevel,
} from "@/app/studio/_components/codevalancheStudioScreenReaderPreference.ts"
import type {
  CodevalancheAppearanceControlRow,
  CodevalancheAppearanceFontOption,
} from "@/app/studio/_components/codevalancheAppearanceSettingsModel.ts"
import { asCodevalancheSettingsTranslationKey as settingsKey } from "@/lib/localization/codevalancheSettingsLocaleKeys"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SETTINGS_ROW_DESCRIPTION_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from "@/lib/ui/settings-layout-styles.ts"
import { cn } from "@/lib/utils"

export const APPEARANCE_FOCUS_CLASS = "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cv-border-strong)] focus-visible:border-[var(--cv-border-strong)]"
export const APPEARANCE_CARD_CLASS = SETTINGS_CARD_CLASS

export function isMacPlatform(): boolean {
  return typeof navigator !== "undefined" && /mac/i.test(navigator.platform)
}

export function localizeAppearanceFontOptions(
  options: readonly CodevalancheAppearanceFontOption[],
): readonly CodevalancheAppearanceFontOption[] {
  return options.map((option) => ({
    ...option,
    label: option.id === "default"
      ? settingsT("settings.appearance.font.default")
      : option.id === "system" ? settingsT("settings.appearance.font.system") : option.label,
  }))
}

/** A group title only: the sentence that used to sit under each one is retired (owner, 12 Oct 2026). */
export function AppearanceSectionHeading(input: { title: string }) {
  return <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{input.title}</h3>
}

/** f72: how much the screen reader is told about the open conversation (three levels). */
export function AppearanceScreenReaderRow() {
  const level = useCodevalancheScreenReaderLevel()
  const label = settingsT("settings.appearance.screenReader.label")
  return (
    <AppearanceRow row={{ id: "screenReader", kind: "mode", label, description: settingsT("settings.appearance.screenReader.description"), disabled: false, disabledReason: null }}>
      {level !== CODEVALANCHE_SCREEN_READER_LEVEL_DEFAULT ? (
        <AppearanceResetButton
          label={settingsT("settings.common.resetRow", { row: label })}
          onClick={() => writeCodevalancheScreenReaderLevel(CODEVALANCHE_SCREEN_READER_LEVEL_DEFAULT)}
        />
      ) : null}
      <SegmentedControl<CodevalancheScreenReaderLevel>
        role="radiogroup"
        ariaLabel={label}
        className="[&_button]:focus-visible:ring-[var(--cv-border-strong)]"
        value={level}
        options={CODEVALANCHE_SCREEN_READER_LEVELS.map((value) => ({
          value,
          label: settingsT(settingsKey(`settings.appearance.screenReader.${value}`)),
        }))}
        onValueChange={writeCodevalancheScreenReaderLevel}
      />
    </AppearanceRow>
  )
}

export function AppearanceNewBarRow() {
  const enabled = useSyncExternalStore(subscribeCodevalancheStudioProjectTabs, readCodevalancheStudioNewBarEnabled, readCodevalancheStudioNewBarServerSnapshot)
  const label = settingsT("settings.appearance.newBar.label")
  return (
    <AppearanceRow row={{ id: "newBar", kind: "toggle", label, description: settingsT("settings.appearance.newBar.description"), disabled: false, disabledReason: null }}>
      <Switch aria-label={label} checked={enabled} onCheckedChange={writeCodevalancheStudioNewBarEnabled} />
    </AppearanceRow>
  )
}

/**
 * One labelled row. `inline` keeps the control at the row's end, the shape a
 * switch or a short field wants; `stacked` gives a wide control (a gallery, a
 * set of preview cards) the full width under its label.
 */
export function AppearanceRow(input: {
  row: CodevalancheAppearanceControlRow
  layout?: "inline" | "stacked"
  /** A plain fact about this row that is not a reason it is disabled. */
  note?: string | null
  footer?: ReactNode
  children: ReactNode
}) {
  const stacked = input.layout === "stacked"
  return (
    <div
      data-appearance-row={input.row.id}
      className={cn(
        "grid min-w-0 gap-[var(--codevalanche-density-row-gap)] border-b border-[var(--cv-border-subtle)] px-4 py-[var(--codevalanche-density-settings-row-padding-y)] last:border-b-0",
        stacked ? "grid-cols-1" : "sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center",
      )}
    >
      <div className="min-w-0">
        <div className={SETTINGS_ROW_LABEL_CLASS}>{input.row.label}</div>
        {input.row.description ? <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{input.row.description}</p> : null}
        {input.row.disabled && input.row.disabledReason ? (
          <p className="mt-1 max-w-[calc(var(--cv-u)*448)] text-platform-caption text-[var(--cv-fg-muted)]">{input.row.disabledReason}</p>
        ) : null}
        {input.note ? (
          <p data-appearance-row-note={input.row.id} className="mt-1 max-w-[calc(var(--cv-u)*448)] text-platform-caption text-[var(--cv-warning)]">{input.note}</p>
        ) : null}
      </div>
      <div
        className={cn(
          "flex min-w-0 flex-wrap items-center gap-2",
          stacked ? "justify-start" : "justify-end",
          input.row.disabled && "opacity-60",
        )}
      >
        {input.children}
      </div>
      {input.footer ? <div className="min-w-0 sm:col-span-2">{input.footer}</div> : null}
    </div>
  )
}

export function AppearanceResetButton(input: { label: string; onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label={input.label}
      title={input.label}
      onClick={input.onClick}
      data-appearance-reset="row"
      className={cn("size-[var(--cv-control-md)]", APPEARANCE_FOCUS_CLASS)}
    >
      <RotateCcw className="size-[var(--cv-icon)]" />
    </Button>
  )
}
