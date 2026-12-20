"use client"

import { useId, useMemo, useState, type KeyboardEvent, type RefObject } from "react"
import { EmptyState } from "@/components/ui/screen-states"
import { Button } from "@/components/ui/button"
import { Banner } from "@/components/ui/banner"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { SearchField } from "@/components/ui/search-field"
import { SegmentedControl, handleSegmentKeyDown } from "@/components/ui/segmented-control"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { cn } from "@/lib/utils"
import {
  CODEVALANCHE_STUDIO_PROJECT_EMOJIS,
  CODEVALANCHE_STUDIO_ALL_PROJECT_ICON_NAMES,
  CODEVALANCHE_STUDIO_PROJECT_ICON_COLORS,
  CODEVALANCHE_STUDIO_DEFAULT_PROJECT_ICON_COLOR,
  CODEVALANCHE_STUDIO_PROJECT_ICON_NAMES,
  normalizeCodevalancheStudioProjectEmoji,
  normalizeCodevalancheStudioProjectMonogram,
  type CodevalancheStudioProjectIcon,
  type CodevalancheStudioProjectIconColor,
  type CodevalancheStudioProjectIconName,
} from "./codevalancheStudioProjectIcons.ts"
import { CODEVALANCHE_STUDIO_PROJECT_LUCIDE_ICONS, CodevalancheStudioProjectIconMark } from "./CodevalancheStudioProjectIcon"
import { CodevalancheProjectLucideGlyph, useCodevalancheProjectLucideCatalog } from "@/components/ui/icons"
import { restoreCodevalancheDialogFocus } from "./useCodevalancheStudioPanelFocusReturn"

type Tab = "icon" | "emoji" | "monogram"

/** The first letters of the first two words of a name, as the monogram's starting point. */
function suggestCodevalancheStudioProjectMonogram(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  return normalizeCodevalancheStudioProjectMonogram(words.length > 1 ? `${Array.from(words[0])[0]}${Array.from(words[1])[0]}` : words[0] ?? "")
}

const cellClass = (selected: boolean) => cn(
  "flex h-10 w-10 items-center justify-center rounded-[var(--ui-radius-md)] ui-hover-surface",
  PLATFORM_FOCUS_RING_INSET_CLASS, selected ? "bg-[var(--cv-surface-selected)] ring-1 ring-[var(--cv-border-strong)]" : "")

function ColorRow(input: { value: CodevalancheStudioProjectIconColor; onChange(color: CodevalancheStudioProjectIconColor): void }) {
  return <div className="space-y-2">
    <p className="text-platform-caption font-medium text-[var(--cv-fg-muted)]">{t("studio.projectSettings.color")}</p>
    <div role="radiogroup" aria-label={t("studio.projectSettings.color")} onKeyDown={handleSegmentKeyDown} className="flex flex-wrap gap-2">
      {CODEVALANCHE_STUDIO_PROJECT_ICON_COLORS.map((color, index) => <Button variant="native" size="unstyled" key={color} type="button" role="radio"
        data-segment="" tabIndex={input.value === color ? 0 : -1}
        aria-checked={input.value === color} aria-label={t("studio.projectSettings.colorOption", { number: index + 1 })}
        onClick={() => input.onChange(color)}
        className={cn("h-6 w-6 rounded-full ring-offset-2 ring-offset-[var(--cv-surface)]", PLATFORM_FOCUS_RING_INSET_CLASS,
          input.value === color ? "ring-2 ring-[var(--cv-fg-muted)]" : "")}
        style={{ backgroundColor: color }} />)}
    </div>
  </div>
}

/**
 * "Choose project icon": Icons | Emoji | Monogram, each previewed live and kept
 * only on "Save icon". Opening it starts from the project's current icon.
 */
export function CodevalancheStudioProjectIconDialog(input: {
  open: boolean
  onOpenChange(open: boolean): void
  projectName: string
  current: CodevalancheStudioProjectIcon | null
  onSave(icon: CodevalancheStudioProjectIcon): void | boolean
  returnFocusRef?: RefObject<HTMLElement | null>
}) {
  return input.open ? <ProjectIconDialogBody {...input} /> : null
}

function ProjectIconDialogBody(input: Parameters<typeof CodevalancheStudioProjectIconDialog>[0]) {
  const current = input.current
  const [tab, setTab] = useState<Tab>(current?.kind ?? "icon")
  const [saveError, setSaveError] = useState(false)
  const [color, setColor] = useState<CodevalancheStudioProjectIconColor>(current && current.kind !== "emoji" ? current.color : CODEVALANCHE_STUDIO_DEFAULT_PROJECT_ICON_COLOR)
  const [iconName, setIconName] = useState<CodevalancheStudioProjectIconName>(current?.kind === "icon" ? current.name : "folder-code")
  const [emoji, setEmoji] = useState<string>(current?.kind === "emoji" ? current.emoji : CODEVALANCHE_STUDIO_PROJECT_EMOJIS[0])
  const [pasted, setPasted] = useState("")
  const [search, setSearch] = useState("")
  const [visibleCount, setVisibleCount] = useState(80)
  const { catalog, loading: catalogLoading, failed: catalogFailed, retry: retryCatalog } = useCodevalancheProjectLucideCatalog(tab === "icon")
  const matchingIcons = useMemo(() => {
    const query = search.trim().toLocaleLowerCase().replace(/[\s_]+/gu, "-")
    if (query) return CODEVALANCHE_STUDIO_ALL_PROJECT_ICON_NAMES.filter(name => name.includes(query))
    const selected = current?.kind === "icon" ? [current.name] : []
    const top = [...new Set<string>([...selected, ...CODEVALANCHE_STUDIO_PROJECT_ICON_NAMES])]
    const featured = new Set<string>(top)
    return [...top, ...CODEVALANCHE_STUDIO_ALL_PROJECT_ICON_NAMES.filter(name => !featured.has(name))]
  }, [search, current])
  // An icon whose drawing has not loaded yet is left out rather than shown switched off.
  const drawableIcons = catalog ? matchingIcons : matchingIcons.filter(name => !!CODEVALANCHE_STUDIO_PROJECT_LUCIDE_ICONS[name])
  const shownIcons = drawableIcons.slice(0, visibleCount)
  const focusIcon = shownIcons.includes(iconName) && (!!catalog || !!CODEVALANCHE_STUDIO_PROJECT_LUCIDE_ICONS[iconName]) ? iconName
    : shownIcons.find(name => !!catalog || !!CODEVALANCHE_STUDIO_PROJECT_LUCIDE_ICONS[name])
  const onIconKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const columns = getComputedStyle(event.currentTarget).gridTemplateColumns.split(" ").length || 1
    const keys: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }
    if (!(event.key in keys) && event.key !== "Home" && event.key !== "End") return
    const current = shownIcons.indexOf((event.target as HTMLElement).getAttribute("data-icon-name") ?? "")
    if (current < 0 || !shownIcons.length) return
    const direction = getComputedStyle(event.currentTarget).direction === "rtl" ? -1 : 1
    const delta = keys[event.key] * (["ArrowLeft", "ArrowRight"].includes(event.key) ? direction : 1)
    const next = event.key === "Home" ? 0 : event.key === "End" ? shownIcons.length - 1 : Math.max(0, Math.min(shownIcons.length - 1, current + delta))
    const button = event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-icon-name]")[next]
    event.preventDefault()
    if (!button) return
    setIconName(shownIcons[next]); button.focus()
  }
  const [letters, setLetters] = useState(current?.kind === "monogram" ? current.letters : suggestCodevalancheStudioProjectMonogram(input.projectName))
  const lettersId = useId(), pasteId = useId(), searchId = useId(), panelId = useId()
  const monogram = normalizeCodevalancheStudioProjectMonogram(letters)
  const chosen: CodevalancheStudioProjectIcon | null = tab === "icon" ? { kind: "icon", name: iconName, color }
    : tab === "emoji" ? { kind: "emoji", emoji }
    : monogram ? { kind: "monogram", letters: monogram, color } : null
  const iconAvailable = !!CODEVALANCHE_STUDIO_PROJECT_LUCIDE_ICONS[iconName] || !!catalog || (current?.kind === "icon" && current.name === iconName)
  return <Dialog open onOpenChange={input.onOpenChange}>
    <DialogContent data-testid="project-icon-dialog" className="flex h-[min(38rem,calc(100dvh-2rem))] flex-col sm:max-w-xl" onCloseAutoFocus={event => {
      if (input.returnFocusRef) {
        event.preventDefault()
        restoreCodevalancheDialogFocus(input.returnFocusRef.current, null)
      }
    }} onEscapeKeyDown={event => {
      if (tab === "icon" && search && document.activeElement?.id === searchId) { event.preventDefault(); setSearch(""); setVisibleCount(80) }
    }}>
      <DialogHeader className="shrink-0">
        <DialogTitle>{t("studio.projectSettings.iconDialogTitle")}</DialogTitle>
        <DialogDescription>{t("studio.projectSettings.iconDialogDescription")}</DialogDescription>
      </DialogHeader>
      <SegmentedControl role="tablist" value={tab} onValueChange={setTab} ariaLabel={t("studio.projectSettings.iconDialogTitle")} className="w-fit max-w-full shrink-0 self-start"
        options={[
          { value: "icon", label: t("studio.projectSettings.tabIcons"), id: `${panelId}-icon`, controls: panelId, testId: "project-icon-tab-icons" },
          { value: "emoji", label: t("studio.projectSettings.tabEmoji"), id: `${panelId}-emoji`, controls: panelId, testId: "project-icon-tab-emoji" },
          { value: "monogram", label: t("studio.projectSettings.tabMonogram"), id: `${panelId}-monogram`, controls: panelId, testId: "project-icon-tab-monogram" },
        ]} />
      <div key={tab} role="tabpanel" id={panelId} aria-labelledby={`${panelId}-${tab}`} className="-m-1 min-h-0 flex-1 overflow-y-auto p-1">
        {tab === "icon" ? <div className="flex h-full min-h-0 flex-col gap-4">
          <ColorRow value={color} onChange={setColor} />
          <SearchField id={searchId} size="sm" value={search} aria-label={`${t("studio.componentCopy.search")} ${t("studio.projectSettings.tabIcons")}`} placeholder={t("studio.componentCopy.search")}
            clearLabel={t("studio.componentCopy.clearSearch")} inputClassName="py-0 leading-[calc(22/14)]" onValueChange={value => { setSearch(value); setVisibleCount(80) }} />
          {catalogLoading ? <p role="status" className="text-platform-caption text-[var(--cv-fg-muted)]">{t("studio.core.loading")}</p> : null}
          {catalogFailed ? <div role="status" className="flex items-center gap-2 text-platform-caption text-[var(--cv-danger)]">{t("studio.coordinator.unavailable")} <Button variant="ghost" size="sm" onClick={retryCatalog}>{t("studio.core.tryAgain")}</Button></div> : null}
          <div className="min-h-[var(--cv-control-lg)] flex-1 overflow-y-auto p-1">
          <div role="radiogroup" aria-label={t("studio.projectSettings.tabIcons")} onKeyDown={onIconKeyDown} className="grid grid-cols-[repeat(auto-fit,minmax(40px,1fr))] gap-1 sm:grid-cols-10">
            {shownIcons.map((name) => {
              const Icon = CODEVALANCHE_STUDIO_PROJECT_LUCIDE_ICONS[name]
              return <Button variant="native" size="unstyled" key={name} type="button" role="radio" aria-checked={iconName === name} aria-label={name} title={name} data-icon-name={name} tabIndex={name === focusIcon ? 0 : -1}
                onClick={() => setIconName(name)} className={cellClass(iconName === name)}>
                {Icon ? <Icon aria-hidden className="size-[var(--cv-icon-lg)]" style={{ color }} /> : <CodevalancheProjectLucideGlyph name={name} catalog={catalog} className="size-[var(--cv-icon-lg)]" style={{ color }} />}
              </Button>
            })}
          </div>
          {!matchingIcons.length ? <EmptyState variant="inline" role="status" className="py-3 text-platform-caption text-[var(--cv-fg-muted)]" message={t("studio.emptyState.noMatches")} /> : null}
          {/* Counted on what can be drawn now: before the catalog loads, more would show nothing. */}
          {visibleCount < drawableIcons.length ? <Button variant="ghost" size="sm" className="mt-2" onClick={() => setVisibleCount(count => count + 80)}>{t("studio.control.showMore", { count: Math.min(80, drawableIcons.length - visibleCount) })}</Button> : null}
          </div>
        </div> : null}
        {tab === "emoji" ? <div className="space-y-4">
          <div role="radiogroup" aria-label={t("studio.projectSettings.tabEmoji")} onKeyDown={handleSegmentKeyDown} className="grid grid-cols-[repeat(auto-fit,minmax(40px,1fr))] gap-1 sm:grid-cols-10">
            {CODEVALANCHE_STUDIO_PROJECT_EMOJIS.map(value => <Button variant="native" size="unstyled" key={value} type="button" role="radio" aria-checked={emoji === value}
              data-segment="" tabIndex={value === (CODEVALANCHE_STUDIO_PROJECT_EMOJIS.some(option => option === emoji) ? emoji : CODEVALANCHE_STUDIO_PROJECT_EMOJIS[0]) ? 0 : -1}
              aria-label={value} onClick={() => { setEmoji(value); setPasted("") }} className={cn(cellClass(emoji === value), "text-platform-display leading-none")}>{value}</Button>)}
          </div>
          <div className="space-y-2">
            <label htmlFor={pasteId} className="text-platform-caption font-medium text-[var(--cv-fg-muted)]">{t("studio.projectSettings.pasteEmoji")}</label>
            <Input id={pasteId} value={pasted} placeholder={t("studio.projectSettings.pasteEmojiPlaceholder")}
              onChange={event => { setPasted(event.target.value); const value = normalizeCodevalancheStudioProjectEmoji(event.target.value); if (value) setEmoji(value) }} />
          </div>
        </div> : null}
        {tab === "monogram" ? <div className="space-y-4">
          <ColorRow value={color} onChange={setColor} />
          <div className="flex items-center gap-4">
            <CodevalancheStudioProjectIconMark icon={monogram ? { kind: "monogram", letters: monogram, color } : null} size={56} />
            <div className="min-w-0 flex-1 space-y-2">
              <label htmlFor={lettersId} className="text-platform-label font-medium">{t("studio.projectSettings.letters")}</label>
              <Input id={lettersId} value={letters} maxLength={8} onChange={event => setLetters(event.target.value)} />
              <p className="text-platform-caption text-[var(--cv-fg-muted)]">{t("studio.projectSettings.lettersHint")}</p>
            </div>
          </div>
        </div> : null}
      </div>
      {saveError ? <Banner tone="danger" className="shrink-0">{t("studio.hub.new.iconNotSaved")}</Banner> : null}
      <DialogFooter className="shrink-0">
        <Button type="button" variant="outline" onClick={() => input.onOpenChange(false)}>{t("studio.core.cancel")}</Button>
        {chosen && (tab !== "icon" || iconAvailable) ? <Button type="button" data-testid="project-icon-save" onClick={() => {
          try {
            if (input.onSave(chosen) === false) { setSaveError(true); return }
            setSaveError(false); input.onOpenChange(false)
          } catch { setSaveError(true) }
        }}>
          {t("studio.projectSettings.saveIcon")}</Button> : null}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
