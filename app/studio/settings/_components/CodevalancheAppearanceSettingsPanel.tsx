"use client"
import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"

import { Input } from "@/components/ui/input"
import { Range } from "@/components/ui/range"
import { SegmentedControl } from "@/components/ui/segmented-control"

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import { Minus, Plus, RotateCcw } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useCodevalancheAppearance } from "@/lib/ui/codevalancheAppearanceRuntime.ts"
import {
  detectCodevalancheFontFamilyInDocument,
  type CodevalancheFontDetection,
} from "@/lib/ui/codevalanche-font-detection.ts"
import {
  isCodevalancheDesktopAppIconSupported,
  readCodevalancheDesktopAppIconFromGlobal,
  setCodevalancheDesktopAppIconFromGlobal,
} from "@/lib/desktop/codevalancheDesktopAppIconClient.ts"
import {
  listCodevalancheAppIconOptions,
  type CodevalancheAppIconId,
} from "@/lib/ui/codevalanche-app-icon.ts"
import { normalizeCodevalancheHex } from "@/lib/ui/theme-derivation.ts"
import {
  MAX_CHAT_FONT_SIZE_PX,
  MAX_TERMINAL_FONT_SIZE_PX,
  MIN_CHAT_FONT_SIZE_PX,
  MIN_TERMINAL_FONT_SIZE_PX,
} from "@/lib/ui/typography-scale.ts"
import {
  DEFAULT_CODEVALANCHE_THEME_STATE,
  resetCodevalancheTypographyAndSpacing,
  resolveCodevalancheThemePack,
  setCodevalancheChatFontSize,
  setCodevalancheNativeFontSmoothing,
  setCodevalancheThemeFonts,
  setCodevalancheThemePreference,
  setCodevalancheTerminalFontSize,
  setCodevalancheUiDensity,
  updateCodevalancheThemeSeeds,
  type CodevalancheThemePreference,
  type CodevalancheThemeState,
  type CodevalancheThemeVariant,
  type CodevalancheUiDensity,
} from "@/lib/ui/theme-state.ts"
import { cn } from "@/lib/utils"
import {
  SETTINGS_GROUP_CLASS,
  SETTINGS_PAGE_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
} from "@/lib/ui/settings-layout-styles.ts"
import {
  CODEVALANCHE_APPEARANCE_CODE_FONT_OPTIONS,
  CODEVALANCHE_APPEARANCE_CONTRAST_BOUNDS,
  CODEVALANCHE_APPEARANCE_DENSITY_OPTIONS,
  CODEVALANCHE_APPEARANCE_MODE_OPTIONS,
  CODEVALANCHE_APPEARANCE_UI_FONT_OPTIONS,
  clampCodevalancheAppearanceContrast,
  findCodevalancheAppearanceControlRow,
  listCodevalancheAppearanceColorPresets,
  listCodevalancheAppearanceControlRows,
  listCodevalancheAppearanceThemePackControlRows,
  type CodevalancheAppearanceColorPreset,
  type CodevalancheAppearanceControlRow,
  type CodevalancheAppearanceFontOption,
  type CodevalancheAppearanceThemeSwatch,
} from "@/app/studio/_components/codevalancheAppearanceSettingsModel.ts"
import {
  translateCodevalancheSettings as settingsT,
} from "@/lib/localization/codevalancheSettingsLocalization";
import { asCodevalancheSettingsTranslationKey as settingsKey } from "@/lib/localization/codevalancheSettingsLocaleKeys"
import {
  APPEARANCE_CARD_CLASS,
  APPEARANCE_FOCUS_CLASS,
  AppearanceNewBarRow,
  AppearanceResetButton,
  AppearanceRow,
  AppearanceScreenReaderRow,
  AppearanceSectionHeading,
  isMacPlatform,
  localizeAppearanceFontOptions,
} from "./CodevalancheAppearanceRowPrimitives"
import { AppearanceThemePackEditor } from "./CodevalancheAppearanceThemePackEditor"

const APPEARANCE_FIELD_CLASS = "h-[var(--codevalanche-density-control-height)] px-3 text-platform-caption font-medium focus:ring-[var(--cv-border-strong)] focus-visible:ring-[var(--cv-border-strong)] focus-visible:border-[var(--cv-border-strong)]"
/** The segmented control every small option group shares, so mode, density and the like read as one family. */
const RESET_BUTTON_CLASS = "h-8 px-2 text-platform-caption focus-visible:ring-[var(--cv-border-strong)]"

function localizeAppearanceRow(row: CodevalancheAppearanceControlRow): CodevalancheAppearanceControlRow {
  const key = `settings.appearance.rows.${row.id}`
  return {
    ...row,
    label: settingsT(settingsKey(`${key}.label`)),
    description: row.description === null ? null : settingsT(settingsKey(`${key}.description`)),
    disabledReason: row.disabledReason ? settingsT(settingsKey(`${key}.disabledReason`)) : null,
  }
}

/**
 * Codevalanche's Appearance editor.
 *
 * The page deliberately owns no persisted state and does not project CSS. It
 * is only an editor over the global appearance runtime, which keeps the choice
 * active when this dialog closes and across the windows of one profile.
 */
export function CodevalancheAppearanceSettingsPanel(input: { platform?: "desktop" | "browser" } = {}) {
  const nativeAppearance = input.platform !== "browser"
  const { state, systemDark, variant, updateState } = useCodevalancheAppearance()
  /**
   * The desktop bridge is not observable on the server, and a first render that
   * guessed would be markup the client contradicts -- which React reports as a
   * hydration mismatch and repairs by throwing the server tree away. Render the
   * honest browser answer, then correct once the bridge is visible.
   */
  const [appIconSupported, setAppIconSupported] = useState(false)
  const [macPlatform, setMacPlatform] = useState(false)
  useEffect(() => {
    setAppIconSupported(nativeAppearance && isCodevalancheDesktopAppIconSupported())
    setMacPlatform(nativeAppearance && isMacPlatform())
  }, [nativeAppearance])
  const rows = listCodevalancheAppearanceControlRows(state, {
    systemDark,
    appIconEnabled: appIconSupported,
  }).map(localizeAppearanceRow)
  const modeRow = findCodevalancheAppearanceControlRow(rows, "mode")
  const uiDensityRow = findCodevalancheAppearanceControlRow(rows, "uiDensity")
  const chatFontSizeRow = findCodevalancheAppearanceControlRow(rows, "chatFontSize")
  const terminalFontSizeRow = findCodevalancheAppearanceControlRow(rows, "terminalFontSize")
  const nativeFontSmoothingRow = findCodevalancheAppearanceControlRow(rows, "nativeFontSmoothing")
  const appIconRow = findCodevalancheAppearanceControlRow(rows, "appIcon")
  const showNativeFontSmoothing = macPlatform
  const packRows = listCodevalancheAppearanceThemePackControlRows(state, variant, {
    systemDark,
  }).map(localizeAppearanceRow)
  const fontRows = listCodevalancheAppearanceThemePackControlRows(state, variant).map(localizeAppearanceRow)
  const uiFontRow = findCodevalancheAppearanceControlRow(fontRows, "uiFont")
  const codeFontRow = findCodevalancheAppearanceControlRow(fontRows, "codeFont")
  const setFont = (kind: "ui" | "code", value: string) => updateState((current) => {
    const fonts = { [kind]: value.trim() || null }
    const next = setCodevalancheThemeFonts(setCodevalancheThemeFonts(current, "light", fonts), "dark", fonts)
    return kind === "ui" ? { ...next, systemUiFont: value === "" } : next
  })
  const typographyAtDefaults =
    state.textScalePercent === 100
    && state.systemUiFont === DEFAULT_CODEVALANCHE_THEME_STATE.systemUiFont
    && state.uiDensity === DEFAULT_CODEVALANCHE_THEME_STATE.uiDensity
    && state.chatFontSizePx === DEFAULT_CODEVALANCHE_THEME_STATE.chatFontSizePx
    && state.terminalFontSizePx === DEFAULT_CODEVALANCHE_THEME_STATE.terminalFontSizePx
    && state.seeds.light.fonts.ui === null && state.seeds.dark.fonts.ui === null
    && state.seeds.light.fonts.code === null && state.seeds.dark.fonts.code === null
    && state.nativeFontSmoothing === DEFAULT_CODEVALANCHE_THEME_STATE.nativeFontSmoothing

  return (
    <section aria-labelledby="codevalanche-appearance-title" className={SETTINGS_PAGE_CLASS}>
      <h2 id="codevalanche-appearance-title" className={SETTINGS_PAGE_TITLE_CLASS}>
        {settingsT("settings.appearance.title")}</h2>

      <section className={SETTINGS_GROUP_CLASS} aria-label={settingsT("settings.appearance.themePacks")}>
        <AppearanceThemePackEditor
          modeRowId={modeRow.id}
          modeControl={(
            <AppearanceModeControl
              row={modeRow}
              state={state}
              systemDark={systemDark}
              onChange={(preference) => updateState((current) => setCodevalancheThemePreference(current, preference))}
            />
          )}
          rows={packRows}
          variant={variant}
          isActive
          macPlatform={macPlatform}
          state={state}
          onStateChange={updateState}
          renderColorControl={({ row, rowId, value, defaultValue }) => (
            <AppearanceColorControl
              row={row}
              value={value}
              presets={listCodevalancheAppearanceColorPresets(rowId, variant)}
              onChange={(next) => updateState((current) => updateCodevalancheThemeSeeds(current, variant, { [rowId]: next }))}
              onReset={value !== defaultValue
                ? () => updateState((current) => updateCodevalancheThemeSeeds(current, variant, { [rowId]: defaultValue }))
                : undefined}
            />
          )}
          renderContrastControl={({ row, seeds, defaultContrast }) => (
            <AppearanceContrastControl
              row={row}
              variant={variant}
              seeds={seeds}
              onChange={(next) => updateState((current) => updateCodevalancheThemeSeeds(current, variant, { contrast: next }))}
              onReset={seeds.contrast !== defaultContrast
                ? () => updateState((current) => updateCodevalancheThemeSeeds(current, variant, { contrast: defaultContrast }))
                : undefined}
            />
          )}
        />
      </section>

      {nativeAppearance && appIconSupported ? <section className={SETTINGS_GROUP_CLASS}>
        <AppearanceSectionHeading title={settingsT("settings.appearance.app")} />
        <div className={APPEARANCE_CARD_CLASS}>
          <AppearanceRow row={appIconRow}>
            <AppearanceAppIconControl row={appIconRow} />
          </AppearanceRow>
        </div>
      </section> : null}

      <section className={SETTINGS_GROUP_CLASS} data-appearance-typography>
        <div className="flex min-h-8 flex-wrap items-center justify-between gap-3">
          <AppearanceSectionHeading title={settingsT("settings.appearance.typographyAndSpacing")} />
          {/* Offered only once something here differs from the defaults, like every other reset on this page. */}
          {typographyAtDefaults ? null : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-appearance-reset="typography"
              onClick={() => updateState((current) => resetCodevalancheTypographyAndSpacing(current))}
              className={RESET_BUTTON_CLASS}
            >
              <RotateCcw className="size-[var(--cv-icon)]" />
              {settingsT("settings.appearance.resetTypography")}</Button>
          )}
        </div>
        <div className={APPEARANCE_CARD_CLASS}>
          <AppearanceRow row={uiFontRow}>
            <AppearanceFreeFontControl value={state.systemUiFont ? "" : state.seeds[variant].fonts.ui ?? ""}
              ariaLabel={uiFontRow.label} placeholder={settingsT("settings.appearance.systemDefault")}
              options={localizeAppearanceFontOptions(CODEVALANCHE_APPEARANCE_UI_FONT_OPTIONS)} allowCustom={false}
              onChange={(value) => setFont("ui", value)} />
          </AppearanceRow>
          <AppearanceRow row={codeFontRow} footer={<AppearanceCodeFontPreview />}>
            <AppearanceFreeFontControl value={state.seeds[variant].fonts.code ?? ""}
              ariaLabel={codeFontRow.label} placeholder={settingsT("settings.appearance.defaultCodeFont")}
              options={localizeAppearanceFontOptions(CODEVALANCHE_APPEARANCE_CODE_FONT_OPTIONS)}
              onChange={(value) => setFont("code", value)} />
          </AppearanceRow>
          <AppearanceRow row={uiDensityRow}>
            {state.uiDensity !== DEFAULT_CODEVALANCHE_THEME_STATE.uiDensity ? (
              <AppearanceResetButton
                label={settingsT("settings.common.resetRow", { row: uiDensityRow.label })}
                onClick={() => updateState((current) => setCodevalancheUiDensity(current, DEFAULT_CODEVALANCHE_THEME_STATE.uiDensity))}
              />
            ) : null}
            <SegmentedControl<CodevalancheUiDensity>
              role="radiogroup"
              ariaLabel={uiDensityRow.label}
              className="[&_button]:focus-visible:ring-[var(--cv-border-strong)]"
              value={state.uiDensity}
              options={CODEVALANCHE_APPEARANCE_DENSITY_OPTIONS.map((option) => ({
                value: option.value,
                label: settingsT(settingsKey(`settings.appearance.density.${option.value}`)),
              }))}
              onValueChange={(density) => updateState((current) => setCodevalancheUiDensity(current, density))}
            />
          </AppearanceRow>
          <AppearanceRow row={chatFontSizeRow}>
            <AppearanceNumberControl
              value={state.chatFontSizePx}
              min={MIN_CHAT_FONT_SIZE_PX}
              max={MAX_CHAT_FONT_SIZE_PX}
              ariaLabel={chatFontSizeRow.label}
              onChange={(value) => updateState((current) => setCodevalancheChatFontSize(current, value))}
              onReset={state.chatFontSizePx !== DEFAULT_CODEVALANCHE_THEME_STATE.chatFontSizePx
                ? () => updateState((current) => setCodevalancheChatFontSize(current, DEFAULT_CODEVALANCHE_THEME_STATE.chatFontSizePx))
                : undefined}
            />
          </AppearanceRow>
          <AppearanceRow row={terminalFontSizeRow}>
            <AppearanceNumberControl
              value={state.terminalFontSizePx}
              min={MIN_TERMINAL_FONT_SIZE_PX}
              max={MAX_TERMINAL_FONT_SIZE_PX}
              ariaLabel={terminalFontSizeRow.label}
              onChange={(value) => updateState((current) => setCodevalancheTerminalFontSize(current, value))}
              onReset={state.terminalFontSizePx !== DEFAULT_CODEVALANCHE_THEME_STATE.terminalFontSizePx
                ? () => updateState((current) => setCodevalancheTerminalFontSize(current, DEFAULT_CODEVALANCHE_THEME_STATE.terminalFontSizePx))
                : undefined}
            />
          </AppearanceRow>
          {(["textScale", "reduceMotion"] as const).map((id) => {
            const label = settingsT(settingsKey(`settings.appearance.comfort.${id}.label`))
            return <AppearanceRow key={id} row={{ id, kind: id === "textScale" ? "number" : "toggle", label,
              description: settingsT(settingsKey(`settings.appearance.comfort.${id}.description`)), disabled: false, disabledReason: null }}>
              {id === "textScale" ? (
                <AppearanceNumberControl value={state.textScalePercent} min={90} max={150} stepSize={10} unit="%" commitOnBlur ariaLabel={label}
                  onChange={(value) => updateState((current) => ({ ...current, textScalePercent: value }))}
                  onReset={state.textScalePercent !== 100 ? () => updateState((current) => ({ ...current, textScalePercent: 100 })) : undefined} />
              ) : <Switch aria-label={label} checked={state[id]} onCheckedChange={(checked) => updateState((current) => ({ ...current, [id]: checked }))} />}
            </AppearanceRow>
          })}
          <AppearanceScreenReaderRow />
          <AppearanceNewBarRow />
          {showNativeFontSmoothing ? (
            <AppearanceRow row={nativeFontSmoothingRow}>
              <Switch
                className="focus-visible:ring-[var(--cv-border-strong)]"
                checked={state.nativeFontSmoothing}
                aria-label={nativeFontSmoothingRow.label}
                onCheckedChange={(checked) => updateState((current) => setCodevalancheNativeFontSmoothing(current, checked))}
              />
              {state.nativeFontSmoothing ? (
                <AppearanceResetButton
                  label={settingsT("settings.common.resetRow", { row: nativeFontSmoothingRow.label })}
                  onClick={() => updateState((current) =>
                    setCodevalancheNativeFontSmoothing(current, DEFAULT_CODEVALANCHE_THEME_STATE.nativeFontSmoothing))}
                />
              ) : null}
            </AppearanceRow>
          ) : null}
        </div>
      </section>

    </section>
  )
}

// ---------------------------------------------------------------------------
// The option-group primitive
// ---------------------------------------------------------------------------

type AppearanceOption<T extends string> = {
  readonly value: T
  readonly label: string
  /** Spoken name when the visible content is not text (a tile, a swatch). */
  readonly ariaLabel?: string
  readonly title?: string
  readonly disabled?: boolean
  /** Extra data attributes a test or a stylesheet can address the option by. */
  readonly attributes?: Readonly<Record<string, string>>
}

/**
 * A WAI-ARIA radio group with ONE tab stop.
 *
 * Every option group on this screen -- mode, density, the theme gallery, the
 * icon tiles -- used to be a row of independent buttons wearing `role="radio"`:
 * Tab stopped on each of them, and the arrow keys did nothing. This primitive
 * gives them the pattern a screen reader user expects: the checked option is
 * the only tab stop, arrows move the choice and focus together, Home and End
 * jump to the ends. When no option is checked (the icon picker before the host
 * answers) the first option takes the stop so the group stays reachable.
 */
function AppearanceOptionGroup<T extends string>(input: {
  label: string
  value: T | null
  options: readonly AppearanceOption<T>[]
  onChange: (value: T) => void
  disabled?: boolean
  className?: string
  optionClassName: (selected: boolean) => string
  renderOption: (option: AppearanceOption<T>, selected: boolean) => ReactNode
}) {
  const buttons = useRef(new Map<T, HTMLButtonElement>())
  const enabled = input.options.filter((option) => !option.disabled && !input.disabled)
  const focusOption = enabled.find((option) => option.value === input.value) ?? enabled[0] ?? input.options[0]

  function moveTo(next: AppearanceOption<T> | undefined) {
    if (!next) return
    input.onChange(next.value)
    buttons.current.get(next.value)?.focus()
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, option: AppearanceOption<T>) {
    if (enabled.length === 0) return
    const index = Math.max(0, enabled.findIndex((candidate) => candidate.value === option.value))
    switch (event.key) {
      case "ArrowRight":
      case "ArrowLeft": {
        const rtl = getComputedStyle(event.currentTarget).direction === "rtl"
        const forward = (event.key === "ArrowRight") !== rtl
        event.preventDefault()
        moveTo(enabled[(index + (forward ? 1 : -1) + enabled.length) % enabled.length])
        return
      }
      case "ArrowDown":
        event.preventDefault()
        moveTo(enabled[(index + 1) % enabled.length])
        return
      case "ArrowUp":
        event.preventDefault()
        moveTo(enabled[(index - 1 + enabled.length) % enabled.length])
        return
      case "Home":
        event.preventDefault()
        moveTo(enabled[0])
        return
      case "End":
        event.preventDefault()
        moveTo(enabled[enabled.length - 1])
        return
      default:
    }
  }

  return (
    <div role="radiogroup" aria-label={input.label} className={input.className}>
      {input.options.map((option) => {
        const selected = option.value === input.value
        const tabStop = option === focusOption
        return (
          <button
            key={option.value}
            ref={(node) => {
              if (node) buttons.current.set(option.value, node)
              else buttons.current.delete(option.value)
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={option.ariaLabel}
            title={option.title}
            tabIndex={tabStop ? 0 : -1}
            disabled={input.disabled || option.disabled}
            data-value={option.value}
            {...option.attributes}
            onClick={() => {
              if (!selected) input.onChange(option.value)
            }}
            onKeyDown={(event) => onKeyDown(event, option)}
            className={input.optionClassName(selected)}
          >
            {input.renderOption(option, selected)}
          </button>
        )
      })}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Mode, with a preview of the pack each choice applies
// ---------------------------------------------------------------------------

export function AppearanceModeControl(input: {
  row: CodevalancheAppearanceControlRow
  state: CodevalancheThemeState
  systemDark: boolean
  onChange: (preference: CodevalancheThemePreference) => void
}) {
  const swatchOf = (variant: CodevalancheThemeVariant): CodevalancheAppearanceThemeSwatch => {
    const pack = resolveCodevalancheThemePack(input.state, variant)
    return { accent: pack.seeds.accent, surface: pack.seeds.surface, ink: pack.seeds.ink }
  }
  const systemVariant: CodevalancheThemeVariant = input.systemDark ? "dark" : "light"
  return (
    <div className="w-full max-w-[calc(var(--cv-u)*264)]">
      <AppearanceOptionGroup<CodevalancheThemePreference>
        label={input.row.label}
        value={input.state.preference}
        options={CODEVALANCHE_APPEARANCE_MODE_OPTIONS.map((option) => ({
          value: option.value,
          label: settingsT(settingsKey(`settings.appearance.modes.${option.value}.label`)),
          title: settingsT(settingsKey(`settings.appearance.modes.${option.value}.description`)),
          attributes: { "data-testid": PLAYLIST_TEST_IDS.settingsThemeMode(option.value) },
        }))}
        onChange={input.onChange}
        className="grid w-full grid-cols-3 gap-2"
        optionClassName={(selected) => cn(
          "flex min-w-0 flex-col items-stretch gap-1 rounded-[var(--cv-radius-panel)] border p-1 text-center transition-colors",
          selected
            ? "border-[var(--cv-border-strong)] bg-[var(--cv-surface)] shadow-sm ring-1 ring-[var(--cv-border-strong)]"
            : "border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] ui-hover-card",
          APPEARANCE_FOCUS_CLASS,
        )}
        renderOption={(option, selected) => {
          const modeSwatch = option.value === "system" ? null : swatchOf(option.value)
          return (
            <>
              <AppearanceModePreview
                mode={option.value}
                light={swatchOf("light")}
                dark={swatchOf("dark")}
                surface={modeSwatch}
              />
              <span
                data-appearance-mode-label
                className={cn(
                  "flex min-h-5 min-w-0 flex-wrap items-center justify-center gap-x-1 px-1 text-platform-caption font-semibold",
                  selected ? "text-[var(--cv-fg)]" : "text-[var(--cv-fg-secondary)]",
                )}
              >
                {option.label}
                {/* In the flow, not pinned to a side: a long translation wraps instead of sliding under the label, and RTL mirrors it. */}
                {option.value === "system" ? (
                  <span data-appearance-mode-resolved className="text-platform-caption font-normal text-[var(--cv-fg-muted)]">
                    {settingsT(settingsKey(`settings.appearance.modes.${systemVariant}.label`))}
                  </span>
                ) : null}
              </span>
            </>
          )
        }}
      />

    </div>
  )
}

function AppearanceModePreview(input: {
  mode: CodevalancheThemePreference
  light: CodevalancheAppearanceThemeSwatch
  dark: CodevalancheAppearanceThemeSwatch
  surface: CodevalancheAppearanceThemeSwatch | null
}) {
  const variants = input.mode === "system"
    ? [input.light, input.dark]
    : [input.surface ?? input.light]
  // Fixed-height miniatures keep all three modes comparable in the pack header.
  return (
    <span
      aria-hidden="true"
      data-appearance-mode-preview={input.mode}
      className={cn("relative block h-8 w-full shrink-0 overflow-hidden rounded-[var(--cv-radius-control)]", input.mode === "system" ? "border-0" : "border border-[var(--cv-border-subtle)]")}
      style={{
        background: input.mode === "system"
          ? `linear-gradient(90deg, ${input.light.surface} 0 50%, ${input.dark.surface} 50% 100%)`
          : `color-mix(in srgb, ${variants[0]?.surface ?? "transparent"} 84%, ${variants[0]?.ink ?? "transparent"})`,
      }}
    >
      <span className={cn("absolute inset-x-[7%] top-1 bottom-0 flex overflow-hidden rounded-t-[var(--cv-radius-control)]", input.mode !== "system" && "border border-b-0 border-[color-mix(in_srgb,var(--cv-fg)_12%,transparent)] shadow-sm")}>
        {variants.map((variant, index) => (
          <span
            key={`${input.mode}-${index}`}
            data-appearance-mode-surface={index === 0 ? input.mode : `${input.mode}-${index}`}
            className="relative min-w-0 flex-1 overflow-hidden"
            style={{ backgroundColor: variant.surface }}
          >
            <span
              className="absolute inset-y-0 left-0 w-[22%] border-r border-[color-mix(in_srgb,var(--cv-fg)_10%,transparent)]"
              style={{ backgroundColor: `color-mix(in srgb, ${variant.surface} 88%, ${variant.ink})` }}
            />
            <span className="absolute inset-y-0 left-[22%] right-0 flex flex-col gap-1 px-2 py-1">
              <span data-appearance-mode-bar className="block h-[3px] w-[62%] shrink-0 rounded-[var(--cv-radius-pill)]" style={{ backgroundColor: variant.ink }} />
              <span data-appearance-mode-bar className="block h-[3px] w-[82%] shrink-0 rounded-[var(--cv-radius-pill)] opacity-55" style={{ backgroundColor: variant.ink }} />
              <span data-appearance-mode-bar className="block h-[3px] w-[48%] shrink-0 rounded-[var(--cv-radius-pill)]" style={{ backgroundColor: variant.accent }} />
              {/* No extra top margin: with the 4 px gap the strip has exactly the 3 px its bar needs inside the 32 px frame. */}
              <span className="flex min-h-0 flex-1 items-center rounded-t-[var(--cv-radius-control)] px-2" style={{ backgroundColor: `color-mix(in srgb, ${variant.surface} 94%, ${variant.ink})` }}>
                <span className="block h-[3px] w-[44%] rounded-[var(--cv-radius-pill)] opacity-50" style={{ backgroundColor: variant.ink }} />
              </span>
            </span>
          </span>
        ))}
      </span>
    </span>
  )
}

function AppearanceCodeFontPreview() {
  return <div aria-hidden="true" data-appearance-code-font-preview className="mt-1 overflow-hidden rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] text-platform-caption"
    style={{ fontFamily: "var(--codevalanche-code-font-family, ui-monospace, monospace)" }}>
    <div className="flex gap-3 bg-[var(--cv-danger-subtle)] px-3 py-1 text-[var(--cv-fg)]"><span className="select-none text-[var(--cv-danger)]">−</span><span>return price * quantity;</span></div>
    <div className="flex gap-3 bg-[var(--cv-success-subtle)] px-3 py-1 text-[var(--cv-fg)]"><span className="select-none text-[var(--cv-success)]">+</span><span>const total = price * quantity;</span></div>
    <div className="bg-[var(--cv-success-subtle)] px-3 pb-1 ps-8 text-[var(--cv-fg)]">return total;</div>
  </div>
}

// ---------------------------------------------------------------------------
// The app icon: what the host is wearing, and where the last change reached
// ---------------------------------------------------------------------------

function AppearanceAppIconControl(input: { row: CodevalancheAppearanceControlRow }) {
  const options = listCodevalancheAppIconOptions()
  // null until the host answers: a ring on "Default" for the first frame was
  // a guess, and on a machine wearing Midnight it was a wrong one.
  const [iconId, setIconId] = useState<CodevalancheAppIconId | null>(null)
  const [changePhase, setChangePhase] = useState<"idle" | "saving" | "failed">("idle")
  const confirmedIcon = useRef<CodevalancheAppIconId | null>(null)
  const selectedIcon = useRef<CodevalancheAppIconId | null>(null)
  const lifecycle = useRef(0)
  const intent = useRef(0)
  const active = useRef(false)
  const writing = useRef(false)
  const queued = useRef<{ iconId: CodevalancheAppIconId; intent: number; lifecycle: number } | null>(null)
  const disabled = input.row.disabled

  const readConfirmedIcon = useCallback((readLifecycle: number, readIntent: number) => {
    void readCodevalancheDesktopAppIconFromGlobal().then((result) => {
      if (active.current && lifecycle.current === readLifecycle && intent.current === readIntent && result.ok) {
        confirmedIcon.current = result.iconId
        selectedIcon.current = result.iconId
        setIconId(result.iconId)
      }
    })
  }, [])

  useEffect(() => {
    const currentLifecycle = ++lifecycle.current
    active.current = !disabled
    queued.current = null
    setChangePhase(current => current === "saving" ? "idle" : current)
    if (disabled) return
    readConfirmedIcon(currentLifecycle, intent.current)
    return () => {
      active.current = false
      lifecycle.current++
      queued.current = null
    }
  }, [disabled, readConfirmedIcon])

  async function selectIcon(next: CodevalancheAppIconId) {
    if (disabled || !active.current || next === selectedIcon.current) return
    const currentIntent = ++intent.current
    selectedIcon.current = next
    queued.current = { iconId: next, intent: currentIntent, lifecycle: lifecycle.current }
    setIconId(next)
    setChangePhase("saving")
    // Writes are ordered here, not merely hidden after a late native effect.
    // While one is pending, retain the latest user intent for the next write.
    if (writing.current) return
    writing.current = true
    try {
      while (queued.current) {
        const operation = queued.current
        queued.current = null
        const result = await setCodevalancheDesktopAppIconFromGlobal(operation.iconId)
        if (!active.current || lifecycle.current !== operation.lifecycle) continue
        if (result.ok) confirmedIcon.current = result.iconId
        if (intent.current !== operation.intent) continue
        selectedIcon.current = result.ok ? result.iconId : confirmedIcon.current
        setIconId(selectedIcon.current)
        setChangePhase(result.ok ? "idle" : "failed")
        // A refusal before the first read leaves no confirmed icon to restore.
        // Read again without blocking the next write.
        if (!result.ok && confirmedIcon.current === null) readConfirmedIcon(operation.lifecycle, operation.intent)
      }
    } finally {
      writing.current = false
    }
  }

  const iconLabel = (id: CodevalancheAppIconId) => settingsT(settingsKey(`settings.appearance.appIcon.${id}.label`))
  const iconDescription = (id: CodevalancheAppIconId) => settingsT(settingsKey(`settings.appearance.appIcon.${id}.description`))
  return (
    <div className="flex w-full flex-col gap-3" aria-busy={changePhase === "saving"}>
      <div className="flex flex-wrap items-center gap-3">
        <AppearanceOptionGroup<CodevalancheAppIconId>
          label={input.row.label}
          value={iconId}
          disabled={disabled}
          options={options.map((option) => ({
            value: option.id,
            label: iconLabel(option.id),
            ariaLabel: iconLabel(option.id),
            title: iconDescription(option.id),
            attributes: { "data-app-icon": option.id },
          }))}
          onChange={(next) => void selectIcon(next)}
          className="flex items-center gap-2"
          optionClassName={(selected) => cn(
            "grid h-12 w-12 place-items-center rounded-[var(--cv-radius-panel)] border p-0",
            "disabled:cursor-not-allowed disabled:opacity-60",
            selected
              ? "ring-2 ring-[var(--cv-fg)] ring-offset-2 ring-offset-[var(--cv-surface)]"
              : "ui-hover-card border-[var(--cv-border-subtle)]",
            APPEARANCE_FOCUS_CLASS,
          )}
          renderOption={(option) => {
            const entry = options.find((candidate) => candidate.id === option.value)
            return entry ? (
              <img
                src={entry.previewSrc}
                alt=""
                className="h-full w-full rounded-[var(--cv-radius-panel)] object-cover"
              />
            ) : null
          }}
        />

      </div>
      {changePhase === "failed" ? (
        <p role="status" className="max-w-[calc(var(--cv-u)*448)] text-platform-caption text-[var(--cv-danger)]">
          {settingsT("settings.appearance.codevalancheCouldNotChangeTheIconSoIt")}</p>
      ) : null}

    </div>
  )
}

// ---------------------------------------------------------------------------
// Field controls
// ---------------------------------------------------------------------------

export function AppearanceColorControl(input: {
  row: CodevalancheAppearanceControlRow
  value: string
  presets: readonly CodevalancheAppearanceColorPreset[]
  onChange: (next: string) => void
  onReset?: () => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const shown = draft ?? input.value
  const draftIsInvalid = draft !== null && normalizeCodevalancheHex(draft) === null

  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {input.onReset ? (
        <AppearanceResetButton
          label={settingsT("settings.common.resetRowColor", { row: input.row.label })}
          onClick={() => { setDraft(null); input.onReset?.() }}
        />
      ) : null}
      <Input variant="bare"
        type="color"
        value={input.value}
        disabled={input.row.disabled}
        aria-label={settingsT("settings.appearance.chooseRowColor", { row: input.row.label })}
        onChange={(event) => {
          setDraft(null)
          input.onChange(event.target.value.toLowerCase())
        }}
        className={cn(
          "size-[var(--cv-control-md)] cursor-pointer rounded-[var(--cv-radius-control)] border border-[var(--cv-border)] bg-transparent p-1 disabled:cursor-not-allowed",
          APPEARANCE_FOCUS_CLASS,
        )}
      />
      {input.presets.map((preset) => {
        const selected = preset.value === input.value
        return (
          <Button
            variant="native"
            size="unstyled"
            key={preset.id}
            type="button"
            title={preset.label}
            aria-label={`${input.row.label}: ${preset.label}`}
            aria-pressed={selected}
            disabled={input.row.disabled}
            onClick={() => {
              setDraft(null)
              input.onChange(preset.value)
            }}
            style={{ backgroundColor: preset.value }}
            className={cn(
              "h-[var(--cv-control-sm)] w-7 rounded-[var(--cv-radius-control)] border disabled:cursor-not-allowed",
              selected
                ? "border-[var(--cv-border-strong)] ring-2 ring-[var(--cv-border-strong)] ring-offset-2 ring-offset-[var(--cv-surface)]"
                : "border-[var(--cv-border)] ui-hover-card",
              APPEARANCE_FOCUS_CLASS,
            )}
          />
        )
      })}
      <Input
        variant="strong"
        type="text"
        value={shown}
        spellCheck={false}
        disabled={input.row.disabled}
        aria-label={settingsT("settings.appearance.rowHexValue", { row: input.row.label })}
        aria-invalid={draftIsInvalid}
        placeholder={input.presets[0]?.value}
        onChange={(event) => {
          const next = event.target.value
          setDraft(next)
          const parsed = normalizeCodevalancheHex(next)
          if (parsed) input.onChange(parsed)
        }}
        onBlur={() => setDraft(null)}
        className={cn(
          APPEARANCE_FIELD_CLASS,
          "w-[calc(var(--cv-u)*112)] font-normal tabular-nums",
          draftIsInvalid && "border-[var(--cv-danger)] focus:border-[var(--cv-border-strong)] focus:ring-[var(--cv-border-strong)]",
        )}
      />
    </div>
  )
}

/**
 * Compact contrast control. The live theme preview makes its effect visible,
 * so the row only needs the slider, its value, and an optional reset.
 */
function AppearanceContrastControl(input: {
  row: CodevalancheAppearanceControlRow
  variant: CodevalancheThemeVariant
  seeds: CodevalancheThemeState["seeds"][CodevalancheThemeVariant]
  onChange: (next: number) => void
  onReset?: () => void
}) {
  const bounded = clampCodevalancheAppearanceContrast(input.seeds.contrast)
  return (
    <div data-appearance-contrast-control className="flex items-center justify-end gap-3">
      {input.onReset ? (
        <AppearanceResetButton
          label={settingsT("settings.common.resetRow", { row: input.row.label })}
          onClick={input.onReset}
        />
      ) : null}
      <Range
        min={CODEVALANCHE_APPEARANCE_CONTRAST_BOUNDS.min}
        max={CODEVALANCHE_APPEARANCE_CONTRAST_BOUNDS.max}
        step={CODEVALANCHE_APPEARANCE_CONTRAST_BOUNDS.step}
        value={bounded}
        disabled={input.row.disabled}
        aria-label={input.row.label}
        onChange={(event) => input.onChange(clampCodevalancheAppearanceContrast(event.target.value, bounded))}
        className={cn(
          "w-[calc(var(--cv-u)*160)] accent-[var(--cv-accent)] disabled:cursor-not-allowed",
          APPEARANCE_FOCUS_CLASS,
        )}
      />
      <span className="w-[calc(var(--cv-u)*32)] text-right text-platform-caption tabular-nums text-[var(--cv-fg-muted)]">{bounded}</span>
    </div>
  )
}

export function AppearanceNumberControl(input: {
  value: number
  min: number
  max: number
  stepSize?: number
  unit?: string
  commitOnBlur?: boolean
  ariaLabel: string
  onChange: (next: number) => void
  onReset?: () => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const shown = draft ?? String(input.value)
  const stepSize = input.stepSize ?? 1
  const unit = input.unit ?? "px"
  const draftNumber = draft !== null && draft.trim() !== "" ? Number(draft) : NaN
  const stepFrom = input.commitOnBlur && Number.isFinite(draftNumber)
    ? Math.max(input.min, Math.min(input.max, Math.round(draftNumber))) : input.value

  return (
    <div className="flex items-center gap-2">
      {input.onReset ? (
        <AppearanceResetButton
          label={settingsT("settings.common.resetArialabel", { ariaLabel: input.ariaLabel })}
          onClick={input.onReset}
        />
      ) : null}
      <div className="flex h-8 items-center overflow-hidden rounded-[var(--cv-radius-control)] border border-[var(--cv-border)] bg-[var(--cv-surface)]">
      <Button type="button" variant="unstyled" size="unstyled" aria-label={`${input.ariaLabel} − ${stepSize} ${unit}`}
        onPointerDown={(event) => { if (input.commitOnBlur && draft !== null) event.preventDefault() }}
        onClick={() => { setDraft(null); input.onChange(Math.max(input.min, stepFrom - stepSize)) }} className={cn("flex size-[var(--cv-control-md)] items-center justify-center text-[var(--cv-fg-muted)] ui-hover-surface", APPEARANCE_FOCUS_CLASS)}><Minus className="size-[var(--cv-icon)]" aria-hidden="true" /></Button>
      <Input
        variant="strong"
        type="number"
        inputMode="numeric"
        min={input.min}
        max={input.max}
        step={1}
        value={shown}
        aria-label={input.ariaLabel}
        onChange={(event) => {
          const next = event.target.value
          setDraft(next)
          if (next.trim() === "") return
          const number = Number(next)
          if (Number.isFinite(number) && !input.commitOnBlur) input.onChange(number)
        }}
        onBlur={() => {
          if (input.commitOnBlur && draft !== null && draft.trim() !== "") {
            const number = Number(draft)
            if (Number.isFinite(number)) input.onChange(Math.max(input.min, Math.min(input.max, Math.round(number))))
          }
          setDraft(null)
        }}
        onKeyDown={(event) => { if (input.commitOnBlur && event.key === "Enter") event.currentTarget.blur() }}
        className={cn(
          APPEARANCE_FIELD_CLASS,
          "h-8 w-[calc(var(--cv-u)*40)] border-0 bg-transparent px-0 text-center font-normal tabular-nums shadow-none focus-visible:ring-inset [appearance:textfield] [&::-webkit-inner-spin-button]:[-webkit-appearance:none] [&::-webkit-outer-spin-button]:[-webkit-appearance:none]",
        )}
      />
      <Button type="button" variant="unstyled" size="unstyled" aria-label={`${input.ariaLabel} + ${stepSize} ${unit}`}
        onPointerDown={(event) => { if (input.commitOnBlur && draft !== null) event.preventDefault() }}
        onClick={() => { setDraft(null); input.onChange(Math.min(input.max, stepFrom + stepSize)) }} className={cn("flex size-[var(--cv-control-md)] items-center justify-center text-[var(--cv-fg-muted)] ui-hover-surface", APPEARANCE_FOCUS_CLASS)}><Plus className="size-[var(--cv-icon)]" aria-hidden="true" /></Button>
      </div>
      <span className="inline-block w-[calc(var(--cv-u)*20)] shrink-0 text-start text-platform-caption text-[var(--cv-fg-muted)]">{unit}</span>
    </div>
  )
}

/**
 * Detection runs after mount and again per value: the server has no canvas to
 * measure with, so a first render that answered would be markup the client
 * contradicts. Until the effect has measured once the answer is null and the
 * field shows no line at all -- an "unknown" that flashed for one frame and
 * then flipped read as a defect, and for an empty field it was simply wrong.
 */
function useFontDetection(value: string): CodevalancheFontDetection | null {
  const [detection, setDetection] = useState<CodevalancheFontDetection | null>(null)
  useEffect(() => {
    setDetection(detectCodevalancheFontFamilyInDocument(value))
  }, [value])
  return detection
}

/**
 * A free-text family with curated suggestions. The suggestions are a
 * shortlist, not the fonts on this machine -- there is no host command that
 * lists them -- so the control says beneath the field whether what was typed
 * renders here, measured rather than assumed.
 */
function AppearanceFreeFontControl(input: {
  value: string
  placeholder: string
  ariaLabel: string
  options: readonly CodevalancheAppearanceFontOption[]
  onChange: (next: string) => void
  onReset?: () => void
  allowCustom?: boolean
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const [editingCustom, setEditingCustom] = useState(false)
  const shown = draft ?? input.value
  const matchingOption = input.options.find((option) => (option.value ?? "") === input.value)
  const customActive = input.allowCustom !== false && (editingCustom || !matchingOption)
  const detection = useFontDetection(shown)

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-2">
        <Select
          value={customActive ? "custom" : matchingOption?.id ?? "default"}
          onValueChange={(next) => {
            if (next === "custom") {
              setEditingCustom(true)
              setDraft(input.value)
              return
            }
            const option = input.options.find((candidate) => candidate.id === next)
            if (!option) return
            setEditingCustom(false)
            setDraft(null)
            input.onChange(option.value ?? "")
          }}
        >
          <SelectTrigger presentation="caption" size="default" className="w-[calc(var(--cv-u)*224)] shrink-0 focus:ring-[var(--cv-border-strong)] focus-visible:ring-[var(--cv-border-strong)] focus-visible:border-[var(--cv-border-strong)]" aria-label={input.ariaLabel}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {input.options.map((option) => (
              <SelectItem key={option.id} value={option.id}>{option.label}</SelectItem>
            ))}
            {input.allowCustom !== false ? <SelectItem value="custom">{settingsT("settings.surface.custom081ae3")}</SelectItem> : null}
          </SelectContent>
        </Select>
        {input.onReset ? (
          <AppearanceResetButton
            label={settingsT("settings.common.resetArialabel", { ariaLabel: input.ariaLabel })}
            onClick={() => {
              setEditingCustom(false)
              setDraft(null)
              input.onReset?.()
            }}
          />
        ) : null}
      </div>
      {customActive ? (
        <Input
          variant="strong"
          data-appearance-custom-font
          value={shown}
          placeholder={input.placeholder}
          spellCheck={false}
          aria-label={`${input.ariaLabel}: ${settingsT("settings.surface.custom081ae3")}`}
          onChange={(event) => {
            const next = event.target.value
            setDraft(next)
            input.onChange(next)
          }}
          onBlur={() => setDraft(null)}
          className={cn(APPEARANCE_FIELD_CLASS, "w-[calc(var(--cv-u)*224)] font-normal")}
        />
      ) : null}
      {detection === null || detection === "empty" ? null : (
        <p
          data-appearance-font-detection={detection}
          className={cn(
            "max-w-[calc(var(--cv-u)*224)] text-platform-caption",
            detection === "missing" ? "text-[var(--cv-warning)]" : "text-[var(--cv-fg-muted)]",
          )}
        >
          {settingsT(settingsKey(`settings.appearance.font.${detection}`))}
        </p>
      )}
    </div>
  )
}
