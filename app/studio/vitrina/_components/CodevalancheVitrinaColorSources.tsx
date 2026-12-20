"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "../../_components/codevalancheStudioErrors.ts"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { SearchField } from "@/components/ui/search-field"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { vitrinaColorInventoryCopy } from "@/lib/localization/codevalancheVitrinaColorInventoryCopy"
import { vitrinaCoverageCopy } from "@/lib/localization/codevalancheVitrinaCoverageCopy"
import { vitrinaIconCopy } from "@/lib/localization/codevalancheVitrinaIconCopy"

const PAGE_SIZE = 15
const categories = ["literal", "token", "utility", "native", "asset"] as const
type Category = typeof categories[number]
type Filter = Category | "canonical" | "review" | "all"
type Source = { path: string; line: number; context: string }
type ColorEntry = { kind: Category; value: string; preview: string; locations: Source[] }
type Inventory = { scanned: number; unreadable: string[]; entries: ColorEntry[] }

const canonical = new Set([
  "--cv-danger", "--cv-danger-subtle", "--cv-danger-contrast",
  "--cv-warning", "--cv-warning-subtle",
  "--cv-success", "--cv-success-subtle",
  "--cv-info", "--cv-info-subtle",
  "--cv-bg", "--cv-surface", "--cv-surface-raised", "--cv-surface-hover", "--cv-surface-selected", "--cv-chat-surface",
  "--cv-fg", "--cv-fg-secondary", "--cv-fg-muted", "--cv-border-subtle", "--cv-border", "--cv-border-strong",
  "--cv-accent", "--cv-accent-hover", "--cv-accent-contrast", "--cv-accent-subtle", "--cv-focus-ring",
])
const legacy = /^(?:--ui-(?:bg-|text-|border-|brand-accent|danger|warning|success|info)|--codevalanche-(?:red|green|amber|neutral-)|--destructive|--cv-alert-)/u

function matchesColorFilter(entry: ColorEntry, filter: Filter) {
  if (filter === "all") return true
  if (filter === "canonical") return entry.kind === "token" && canonical.has(entry.value)
  if (filter !== "review") return entry.kind === filter
  if (entry.kind === "token") {
    return legacy.test(entry.value) && entry.locations.some(source => /^(?:app\/studio\/|components\/)/u.test(source.path))
  }
  return entry.kind === "literal" && /^#[\dA-F]{6,8}$/u.test(entry.value) &&
    entry.locations.some(source => /^(?:app\/studio\/|components\/).+\.tsx?$/u.test(source.path))
}

export function CodevalancheVitrinaColorSources() {
  const { t, translator } = useCodevalancheStudioLocalization()
  const { title, note, labels } = vitrinaColorInventoryCopy(translator.locale)
  const { empty, error } = vitrinaCoverageCopy(translator.locale)
  const { copy } = vitrinaIconCopy(translator.locale)
  const number = useMemo(() => new Intl.NumberFormat(translator.formattingLocale), [translator.formattingLocale])
  const target = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const [inventory, setInventory] = useState<Inventory>()
  const [failed, setFailed] = useState(false)
  const [reload, setReload] = useState(0)
  const [query, setQuery] = useState("")
  const [category, setCategory] = useState<Filter>("canonical")
  const [page, setPage] = useState(0)

  useEffect(() => {
    if (!target.current) return
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      setVisible(true)
      observer.disconnect()
    }, { rootMargin: "600px" })
    observer.observe(target.current)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!visible) return
    const request = new AbortController()
    fetch("/vitrina/colors.json", { signal: request.signal, cache: "no-store" })
      .then(response => {
        if (!response.ok) throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.vitrinaColorInventoryUnavailable, "Vitrina color inventory unavailable")
        return response.json() as Promise<Inventory>
      })
      .then(value => { if (!request.signal.aborted) setInventory(value) })
      .catch(() => { if (!request.signal.aborted) setFailed(true) })
    return () => request.abort()
  }, [visible, reload])

  const matches = useMemo(() => {
    const term = query.trim().toLowerCase()
    return inventory?.entries.filter(entry => {
      if (!matchesColorFilter(entry, category)) return false
      return !term || [entry.value, entry.preview].some(value => value.toLowerCase().includes(term)) ||
        entry.locations.some(source => [source.path, source.context].some(value => value.toLowerCase().includes(term)))
    }) ?? []
  }, [inventory, category, query])
  const pageCount = Math.ceil(matches.length / PAGE_SIZE)

  return <div ref={target} id="color-sources" data-vitrina-example={title} className="grid min-w-0 gap-3">
    <header className="grid gap-1">
      <h3 data-vitrina-example-title className="text-platform-label font-semibold">{title}</h3>
      <p className="text-platform-caption text-[var(--cv-fg-muted)]">{note}</p>
    </header>
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <SearchField aria-label={t("studio.componentCopy.search")} placeholder={t("studio.componentCopy.search")}
        clearLabel={t("studio.componentCopy.clearSearch")} value={query}
        onValueChange={value => { setQuery(value); setPage(0) }} />
      <Select value={category} onValueChange={value => { setCategory(value as typeof category); setPage(0) }}>
        <SelectTrigger size="sm" aria-label={copy.filter}><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="all">{copy.all}</SelectItem>
          {(["canonical", "review", ...categories] as const).map(key => <SelectItem value={key} key={key}>{labels[key]}</SelectItem>)}
        </SelectContent>
      </Select>
      {inventory && <output className="text-platform-caption text-[var(--cv-fg-muted)]">
        {number.format(matches.length)} / {number.format(inventory.entries.length)}
      </output>}
    </div>
    {failed && <div className="flex items-center gap-2">
      <p role="alert">{error}</p>
      <Button size="sm" variant="outline" onClick={() => { setFailed(false); setReload(value => value + 1) }}>{copy.retry}</Button>
    </div>}
    {inventory && inventory.unreadable.length > 0 && <div role="alert" className="text-platform-caption">
      <p>{error}</p>
      <code dir="ltr" className="break-all">{inventory.unreadable.join(" · ")}</code>
    </div>}
    {visible && !failed && !inventory && <p role="status" className="text-platform-caption">{t("studio.core.loading")}</p>}
    {inventory && matches.length === 0 && <p role="status" className="text-platform-caption">{empty}</p>}
    <ul className="grid min-w-0 gap-2 sm:grid-cols-2 xl:grid-cols-3">
      {matches.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(entry => <Card asChild padding="sm" key={`${entry.kind}:${entry.value}`}>
        <li data-color-source={entry.value} className="grid min-w-0 gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {entry.preview && CSS.supports("color", entry.preview) && <span aria-hidden
              className="size-[var(--cv-control-sm)] shrink-0 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)]"
              style={{ backgroundColor: entry.preview }} />}
            <code dir="ltr" className="min-w-0 break-all text-platform-caption font-semibold">{entry.value}</code>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-platform-caption text-[var(--cv-fg-muted)]">{labels[entry.kind]}</p>
            {entry.kind !== "asset" && <Dialog>
              <DialogTrigger asChild><Button size="sm" variant="ghost">{t("studio.services.details")} ({number.format(entry.locations.length)})</Button></DialogTrigger>
              <DialogContent closeLabel={t("studio.core.close")} className="max-h-[80dvh] min-w-0 overflow-y-auto">
                <DialogTitle><bdi dir="ltr" className="break-all font-mono text-platform-label">{entry.value}</bdi></DialogTitle>
                <DialogDescription>{labels[entry.kind]}</DialogDescription>
                <ul className="grid gap-1">
                  {entry.locations.map((source, index) => <li key={index} dir="ltr" className="break-all text-platform-caption">
                    <code>{source.path}:{source.line}</code>{source.context && <span className="text-[var(--cv-fg-muted)]"> · {source.context}</span>}
                  </li>)}
                </ul>
              </DialogContent>
            </Dialog>}
          </div>
        </li>
      </Card>)}
    </ul>
    {pageCount > 1 && <nav aria-label={title} className="flex flex-wrap items-center gap-2">
      {page > 0 && <Button size="sm" variant="outline" onClick={() => setPage(value => value - 1)}>{copy.previous}</Button>}
      <span className="text-platform-caption" aria-live="polite">{number.format(page + 1)} / {number.format(pageCount)}</span>
      {page < pageCount - 1 && <Button size="sm" variant="outline" onClick={() => setPage(value => value + 1)}>{copy.next}</Button>}
    </nav>}
  </div>
}
