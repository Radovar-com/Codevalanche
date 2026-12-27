"use client"
import { SearchSelect } from "@/components/ui/search-select"
import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"
import { isCodevalancheUiLocaleSelection, type CodevalancheUiLocaleSelection } from "@/lib/localization/codevalancheLocaleCatalog"
import { listCodevalancheUiLocaleOptions, searchCodevalancheUiLocaleOptions } from "@/lib/localization/codevalancheLocaleSelector"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"

/** The interface language: each row also shows the language's own name, and is found by it. */
export function CodevalancheInterfaceLanguageMenu(input: {
  value: CodevalancheUiLocaleSelection
  disabled: boolean
  onChange: (value: CodevalancheUiLocaleSelection) => void
}) {
  const { translator } = useCodevalancheLocalization()
  const options = listCodevalancheUiLocaleOptions(translator)
  return (
    <SearchSelect
      value={input.value}
      count={options.length}
      align="end"
      disabled={input.disabled}
      testId={PLAYLIST_TEST_IDS.settingsLanguageTrigger}
      aria-label={translator.t("settings.language.label")}
      className="min-w-56 max-w-md shrink-0 text-platform-caption"
      words={{
        search: translator.t("settings.language.search"),
        clear: translator.t("common.clearSearch"),
        nothingFound: translator.t("settings.language.noMatch"),
      }}
      onValueChange={(value) => { if (isCodevalancheUiLocaleSelection(value)) input.onChange(value) }}
      find={(query) => searchCodevalancheUiLocaleOptions(options, query, input.value).map((option) => ({
        value: option.value,
        testId: PLAYLIST_TEST_IDS.settingsLanguageOption(option.value),
        label: (
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <span className="truncate">{option.label}</span>
            {option.ownName ? (
              <bdi lang={option.value} className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]">{option.ownName}</bdi>
            ) : null}
          </span>
        ),
      }))}
    >
      {options.find((option) => option.value === input.value)?.label}
    </SearchSelect>
  )
}
