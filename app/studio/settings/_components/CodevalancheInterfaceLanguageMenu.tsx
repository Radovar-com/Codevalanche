"use client"
import { useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { ChevronDown } from "@/components/ui/icons"
import { SearchField } from "@/components/ui/search-field"
import { SELECT_TRIGGER_CLASS } from "@/components/ui/select"
import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"
import { isCodevalancheUiLocaleSelection, type CodevalancheUiLocaleSelection } from "@/lib/localization/codevalancheLocaleCatalog"
import { listCodevalancheUiLocaleOptions, searchCodevalancheUiLocaleOptions } from "@/lib/localization/codevalancheLocaleSelector"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import { cn } from "@/lib/utils"

/**
 * The interface language, picked from a list that can be searched (owner,
 * 26 Dec 2026: with 66 languages a plain list never ends). It opens on the
 * search field, as the Favorites model menu does its list: Down or Tab enters
 * the rows, Up from the first one returns, Enter in the field takes the first
 * row found, and a letter typed anywhere in the list goes to the search.
 */
export function CodevalancheInterfaceLanguageMenu(input: {
  value: CodevalancheUiLocaleSelection
  disabled: boolean
  onChange: (value: CodevalancheUiLocaleSelection) => void
}) {
  const { translator } = useCodevalancheLocalization()
  // What is typed in the open list; null while it is closed, so it always opens on an empty search.
  const [typed, setTyped] = useState<string | null>(null)
  const query = typed ?? ""
  const searchRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const options = listCodevalancheUiLocaleOptions(translator)
  const rows = searchCodevalancheUiLocaleOptions(options, query, input.value)
  const searching = query.trim() !== ""
  const firstRow = () => listRef.current?.querySelector<HTMLElement>('[role="menuitemradio"]')

  function choose(value: string) {
    if (!isCodevalancheUiLocaleSelection(value)) return
    setTyped(null)
    if (value !== input.value) input.onChange(value)
  }

  return (
    <DropdownMenu
      open={typed !== null}
      onOpenChange={(open) => setTyped(open ? "" : null)}
    >
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="native"
          size="unstyled"
          disabled={input.disabled}
          data-size="default"
          data-testid={PLAYLIST_TEST_IDS.settingsLanguageTrigger}
          aria-label={translator.t("settings.language.label")}
          className={cn(SELECT_TRIGGER_CLASS, "min-w-56 max-w-md shrink-0 text-platform-caption")}
        >
          <span className="truncate">{options.find((option) => option.value === input.value)?.label}</span>
          <ChevronDown aria-hidden className="cv-chevron size-[var(--cv-icon)] opacity-50" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sideOffset={6}
        collisionPadding={12}
        aria-label={translator.t("settings.language.label")}
        className="flex w-88 max-w-(--radix-dropdown-menu-content-available-width) flex-col overflow-hidden"
        // The menu focuses itself on opening and when the pointer leaves a row; the search takes both.
        onFocusCapture={(event) => {
          if (event.target !== event.currentTarget) return
          event.stopPropagation()
          searchRef.current?.focus({ preventScroll: true })
        }}
        onKeyDownCapture={(event) => {
          if (event.target === searchRef.current || event.key.length !== 1 || event.key === " ") return
          if (event.ctrlKey || event.metaKey || event.altKey) return
          event.stopPropagation()
          searchRef.current?.focus()
        }}
      >
        <SearchField
          ref={searchRef}
          className="mb-1 shrink-0"
          value={query}
          onValueChange={setTyped}
          placeholder={translator.t("settings.language.search")}
          aria-label={translator.t("settings.language.search")}
          clearLabel={translator.t("common.clearSearch")}
          onKeyDown={(event) => {
            if (event.key === "Escape") return
            if (event.key === "ArrowDown" || (event.key === "Tab" && !event.shiftKey)) {
              event.preventDefault()
              firstRow()?.focus()
            } else if (event.key === "Enter" && !event.nativeEvent.isComposing && searching && rows[0]) {
              event.preventDefault()
              choose(rows[0].value)
            }
            event.stopPropagation()
          }}
        />
        <div
          ref={listRef}
          className="h-cv-favorite-model-menu-h min-h-0 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]"
          onKeyDownCapture={(event) => {
            if (event.key !== "Tab" && !(event.key === "ArrowUp" && event.target === firstRow())) return
            event.preventDefault()
            event.stopPropagation()
            searchRef.current?.focus()
          }}
        >
          <DropdownMenuRadioGroup value={input.value} onValueChange={choose}>
            {rows.map((option, index) => (
              <DropdownMenuRadioItem
                key={option.value}
                value={option.value}
                data-testid={PLAYLIST_TEST_IDS.settingsLanguageOption(option.value)}
                className={cn(searching && index === 0 && "bg-[var(--cv-surface-raised)]")}
              >
                <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
                  <span className="truncate">{option.label}</span>
                  {option.ownName ? (
                    <bdi lang={option.value} className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]">{option.ownName}</bdi>
                  ) : null}
                </span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          {rows.length === 0 ? (
            <p role="status" className="px-3 py-2 text-platform-body text-[var(--cv-fg-muted)]">{translator.t("settings.language.noMatch")}</p>
          ) : null}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
