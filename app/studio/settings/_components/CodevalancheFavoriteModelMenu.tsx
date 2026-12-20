"use client"
import { useRef, useState, type ReactNode } from "react"
import { Check } from "@/components/ui/icons"
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuItemIndicator } from "@/components/ui/dropdown-menu"
import { SearchField } from "@/components/ui/search-field"
import { cn } from "@/lib/utils"
import { ProviderOptionLabel } from "@/app/studio/_components/ProviderIcon"
import { getCodevalancheStudioModelBrandDriverId, getCodevalancheStudioModelDriverId } from "@/app/studio/_components/codevalancheStudioModelPickerGroups"
import type { CodevalancheModelFavorite } from "@/lib/desktop/settings/modelFavoritesSettings"
import { codevalancheModelFavoriteKey } from "@/lib/desktop/settings/modelFavoritesSettings"
import type { CodevalancheChatModelOption } from "@/app/studio/_components/codevalancheStudioModelPickerCatalog"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { matchesCodevalancheModelSearch } from "@/app/studio/_components/codevalancheStudioModelSearch"

/**
 * ONE HEIGHT, EVERY TIME (owner, 12 Oct 2026). The list used to be sized by
 * measuring its first rows in a layout effect, but the menu's portal mounts
 * one pass after that effect: the measurement found no rows, the list stayed
 * unbounded and the menu was as tall as the space under the card — unless some
 * unrelated re-render happened to measure it short. Now the list is a fixed
 * 18rem whenever the catalog has more rows than that holds (typing a search
 * does not make it jump), and the menu is still clamped to the viewport.
 */
const LIST_HEIGHT_CLASS = "h-[var(--cv-size-favorite-model-menu-h)]"
const LIST_MAX_HEIGHT_CLASS = "max-h-[var(--cv-size-favorite-model-menu-max-h)]"
/** Two-line rows measure ~50px: from six rows on, the list overflows 18rem and scrolls. */
const FIXED_HEIGHT_FROM_ROWS = 6

export type CodevalancheFavoriteModelMenuChoice = {
  target: Pick<CodevalancheModelFavorite, "modelId" | "harnessId" | "accountId">
  option: CodevalancheChatModelOption
  detail: string | null
  disabled: boolean
  disabledReason?: "saved" | "unavailable"
}
export function CodevalancheFavoriteModelMenu(input: {
  children: ReactNode
  choices: readonly CodevalancheFavoriteModelMenuChoice[]
  selected?: CodevalancheModelFavorite
  disabled: boolean
  dragToReorder?: boolean
  onSelect: (target: CodevalancheFavoriteModelMenuChoice["target"]) => void
}) {
  const [open, setOpen] = useState(false), [query, setQuery] = useState("")
  const listRef = useRef<HTMLDivElement | null>(null), searchRef = useRef<HTMLDivElement | null>(null)
  // Search and list are one keyboard path: Down/Tab enter the list, Up from its first row or Tab returns.
  const enabledRows = () => [...listRef.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]:not([data-disabled])') ?? []]
  const focusSearch = () => searchRef.current?.querySelector<HTMLInputElement>("input")?.focus()
  // The wheel over this list reaches it inside the modal Settings dialog
  // through the shared menu content (hooks/use-overlay-wheel-ref.ts).
  // Words in any order, as in the composer picker: "opus claude", "gpt 5".
  const choices = input.choices.filter(choice => matchesCodevalancheModelSearch([choice.option.label, choice.detail, getCodevalancheStudioModelDriverId(choice.option)], query))
  const listHeight = input.choices.length >= FIXED_HEIGHT_FROM_ROWS ? LIST_HEIGHT_CLASS : LIST_MAX_HEIGHT_CLASS
  return <DropdownMenu open={open} onOpenChange={next => { if (input.disabled && next) return; setOpen(next); if (next) setQuery("") }}>
    <DropdownMenuTrigger asChild
      onPointerDown={input.dragToReorder ? event => event.preventDefault() : undefined}
      onClick={input.dragToReorder ? event => { if (event.detail > 0) setOpen(value => !value) } : undefined}>{input.children}</DropdownMenuTrigger>
    <DropdownMenuContent presentation="compact" side="bottom" align="start" sideOffset={7} collisionPadding={12}
      aria-label={settingsT("settings.favorites.choose")} style={{ width: 280, maxWidth: "calc(100vw - 24px)" }} className="flex flex-col overflow-hidden">
      <div ref={searchRef} className="shrink-0 pb-2"><SearchField inputClassName="min-h-[var(--cv-control-lg)] ps-[calc(var(--cv-icon)+16px)] pe-[calc(var(--cv-control-sm)+8px)] text-platform-body-lg" value={query} onValueChange={setQuery}
        placeholder={settingsT("settings.favorites.search")} aria-label={settingsT("settings.favorites.search")} clearLabel={settingsT("common.clearSearch")}
        onKeyDown={event => {
          if ((event.key === "ArrowDown" || (event.key === "Tab" && !event.shiftKey)) && enabledRows()[0]) { event.preventDefault(); event.stopPropagation(); enabledRows()[0]!.focus(); return }
          if (!["Escape", "Tab", "ArrowDown", "ArrowUp"].includes(event.key)) event.stopPropagation()
        }} /></div>
      <div ref={listRef} data-testid="codevalanche-model-favorite-menu-list" className={cn("min-h-0 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]", listHeight)}
        onKeyDownCapture={event => {
          if (event.key !== "Tab" && !(event.key === "ArrowUp" && event.target === enabledRows()[0])) return
          event.preventDefault(); event.stopPropagation(); focusSearch()
        }}>
        <DropdownMenuRadioGroup value={input.selected ? codevalancheModelFavoriteKey(input.selected) : ""} onValueChange={key => {
          const choice = choices.find(entry => codevalancheModelFavoriteKey(entry.target) === key && !entry.disabled)
          if (!choice) return
          setOpen(false); input.onSelect(choice.target)
        }}>
          {choices.map(choice => choice.disabled ? <div key={codevalancheModelFavoriteKey(choice.target)} data-favorite-model-row="readonly" className="min-h-[var(--cv-control-lg)] px-2 py-2">
            <ProviderOptionLabel provider={getCodevalancheStudioModelBrandDriverId(choice.option)} label={choice.option.label} className="text-platform-body-lg font-medium" />
            {choice.detail ? <p className="break-words ps-6 text-platform-body-lg text-[var(--cv-fg-muted)]">{choice.detail}</p> : null}
            <p className="ps-6 text-platform-body-lg text-[var(--cv-fg-muted)]">{settingsT(choice.disabledReason === "saved" ? "settings.aiConnections.saved" : "settings.favorites.unavailable")}</p>
          </div> : <DropdownMenuRadioItem key={codevalancheModelFavoriteKey(choice.target)} data-favorite-model-row="selectable" value={codevalancheModelFavoriteKey(choice.target)} indicator="custom" textValue={choice.option.label} className="min-h-[var(--cv-control-lg)]">
            <span className="min-w-0 flex-1"><ProviderOptionLabel provider={getCodevalancheStudioModelBrandDriverId(choice.option)} label={choice.option.label} className="text-platform-body-lg font-medium" />
              {choice.detail ? <span className="block break-words ps-6 text-platform-body-lg text-[var(--cv-fg-muted)]">{choice.detail}</span> : null}</span>
            <DropdownMenuItemIndicator><Check className="size-[var(--cv-icon)]" /></DropdownMenuItemIndicator>
          </DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
        {choices.length === 0 ? <p className="px-2 py-3 text-platform-body-lg text-[var(--cv-fg-muted)]">{settingsT("settings.favorites.noModels")}</p> : null}
      </div>
    </DropdownMenuContent>
  </DropdownMenu>
}
