"use client"
import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"
import { CodevalancheSettingsCannotSaveBanner } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsAtoms"

import { Button } from "@/components/ui/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  createDefaultCodevalancheDesktopLocalizationSettings,
  type CodevalancheDesktopLocalizationSettings,
} from "@/lib/desktop/localization/index.ts"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import {
  isCodevalancheUiLocaleSelection,
  type CodevalancheUiLocaleSelection,
} from "@/lib/localization/codevalancheLocaleCatalog"
import { resolveCodevalancheUiLocale } from "@/lib/localization/codevalancheLocaleResolution"
import {
  describeCodevalancheTimeFormatPreview,
  describeCodevalancheUiLocaleResolution,
  listCodevalancheTimeFormatOptions,
  listCodevalancheUiLocaleOptions,
} from "@/lib/localization/codevalancheLocaleSelector"
import { normalizeCodevalancheTimeFormat } from "@/lib/localization/codevalancheTimeFormat"
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
} from "@/lib/ui/settings-layout-styles"
import { CodevalancheSettingsRow } from "./CodevalancheSettingsRow"

const CODEVALANCHE_LANGUAGE_SETTINGS_TEST_ID = "codevalanche-language-settings"

/**
 * Interface language and clock, in one place, backed by the settings file.
 *
 * THE SENTENCE UNDER THE SELECTOR IS THE POINT. Picking a language is easy;
 * being told what you are actually reading is the hard part, and it is where
 * every localization surface quietly lies. Three separate things can be true
 * here — the language you chose, the language your machine asked for, and the
 * language on screen — and this section names all three rather than collapsing
 * them into a selected option that looks like a promise.
 *
 * The `System language` row in particular stays SELECTED when the operating
 * system asks for something Codevalanche does not ship. It reads
 * "System language: Polish - using English" instead of silently switching the
 * control to English, because the user never chose English and the control must
 * not claim they did.
 *
 * WHAT THIS SECTION DOES NOT DO. It does not touch the conversation: the
 * assistant answers in the language the user writes in, and nothing here
 * reaches the prompt.
 * The caveat paragraphs that said so on screen are gone (owner, 12 Oct 2026):
 * each row keeps its label and the one line that is live information, the
 * resolved language and a sample of the clock.
 */
export function CodevalancheDesktopSettingsLanguageSection(input: {
  settings: CodevalancheDesktopLocalizationSettings
  isSaving: boolean
  canSave: boolean
  disabledReason?: string | null
  onRetry?: () => void
  onChange: (next: CodevalancheDesktopLocalizationSettings) => void
}) {
  const { translator, systemLocales } = useCodevalancheLocalization()
  const disabled = input.isSaving || !input.canSave
  const defaults = createDefaultCodevalancheDesktopLocalizationSettings()

  // Resolved from the value in the CONTROL, not from the value the runtime last
  // read. A user who just picked Japanese must be told immediately that they
  // will be reading English, rather than after a settings round-trip.
  const resolution = resolveCodevalancheUiLocale({
    selection: input.settings.uiLocale,
    systemLocales,
  })
  const presentation = {
    locale: resolution.resolvedLocale,
    timeFormat: input.settings.timeFormat,
  }
  const localeOptions = listCodevalancheUiLocaleOptions(translator)
  const timeFormatOptions = listCodevalancheTimeFormatOptions(translator)

  function patch(partial: Partial<CodevalancheDesktopLocalizationSettings>) {
    input.onChange({ ...input.settings, ...partial })
  }

  return (
    <section className={SETTINGS_GROUP_CLASS} data-testid={CODEVALANCHE_LANGUAGE_SETTINGS_TEST_ID}>
      <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{translator.t("settings.languageAndTime.title")}</h3>

      {!input.canSave ? (
        <CodevalancheSettingsCannotSaveBanner
          reason={input.disabledReason || translator.t("settings.languageAndTime.unavailable")}
          onRetry={input.onRetry}
          retryLabel={translator.t("common.tryAgain")}
        />
      ) : null}

      <div className={SETTINGS_CARD_CLASS}>
        <CodevalancheSettingsRow
          layout="stacked"
          spacing="py-3"
          title={translator.t("settings.language.label")}
          description={describeCodevalancheUiLocaleResolution(resolution, translator)}
          descriptionData={{ "data-codevalanche-locale-resolution": resolution.source }}
        >
            <div className="flex shrink-0 items-center gap-2">
              {/* The platform's own select, not the browser's. A native
                  `<select>` hands its open list to the operating system, which
                  means it cannot be sized, cannot scroll to a chosen height and
                  cannot animate — and with this many languages it opened as a
                  column the height of the screen. */}
              <Select
                value={input.settings.uiLocale}
                disabled={disabled}
                onValueChange={(value) => {
                  if (!isCodevalancheUiLocaleSelection(value)) return
                  patch({ uiLocale: value as CodevalancheUiLocaleSelection })
                }}
              >
                <SelectTrigger presentation="caption" size="default"
                  aria-label={translator.t("settings.language.label")}
                  data-testid={PLAYLIST_TEST_IDS.settingsLanguageTrigger}
                  className="w-[calc(var(--cv-u)*230)] shrink-0"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {localeOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value} data-testid={PLAYLIST_TEST_IDS.settingsLanguageOption(option.value)}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {input.settings.uiLocale !== defaults.uiLocale ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  onClick={() => patch({ uiLocale: defaults.uiLocale })}
                  className="h-8 px-2 text-platform-caption"
                >
                  {translator.t("common.reset")}
                </Button>
              ) : null}
            </div>
        </CodevalancheSettingsRow>

        <CodevalancheSettingsRow
          layout="stacked"
          spacing="py-3"
          title={translator.t("settings.timeFormat.label")}
          description={describeCodevalancheTimeFormatPreview(presentation, translator)}
        >
            <div className="flex shrink-0 items-center gap-2">
              <Select
                value={input.settings.timeFormat}
                disabled={disabled}
                onValueChange={(value) =>
                  patch({ timeFormat: normalizeCodevalancheTimeFormat(value) })}
              >
                <SelectTrigger presentation="caption" size="default"
                  aria-label={translator.t("settings.timeFormat.label")}
                  className="w-[calc(var(--cv-u)*190)] shrink-0"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {timeFormatOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {input.settings.timeFormat !== defaults.timeFormat ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  onClick={() => patch({ timeFormat: defaults.timeFormat })}
                  className="h-8 px-2 text-platform-caption"
                >
                  {translator.t("common.reset")}
                </Button>
              ) : null}
            </div>
        </CodevalancheSettingsRow>
      </div>
    </section>
  )
}
