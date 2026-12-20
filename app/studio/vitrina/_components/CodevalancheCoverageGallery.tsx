"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "../../_components/codevalancheStudioErrors.ts"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { SearchField } from "@/components/ui/search-field"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { vitrinaNativeControlsCopy } from "@/lib/localization/codevalancheVitrinaNativeControlsCopy"
import { VITRINA_COVERAGE_CATEGORIES, vitrinaCoverageCopy } from "@/lib/localization/codevalancheVitrinaCoverageCopy"
import { vitrinaIconCopy } from "@/lib/localization/codevalancheVitrinaIconCopy"
import { vitrinaConversationCopy } from "@/lib/localization/codevalancheVitrinaConversationCopy"
import { vitrinaLifecycleCopy } from "@/lib/localization/codevalancheVitrinaLifecycleCopy"
import { vitrinaWindowTitle } from "./codevalancheVitrinaWindowCopy"
import type { buildVitrinaCoverage } from "../../../../scripts/generate-vitrina-coverage.mjs"

const PAGE_SIZE = 20
type Inventory = ReturnType<typeof buildVitrinaCoverage>
type Category = typeof VITRINA_COVERAGE_CATEGORIES[number]

function SourceDetails({ file, close, details, note }: {
  file: Inventory["files"][number]
  close: string
  details: string
  note: string
}) {
  const [values, setValues] = useState<Record<string, string>>({})
  const tokens = file.evidence.filter(item =>
    (item.category === "tokens" || item.category === "motion") && /^--[\w-]+$/.test(item.symbol),
  )
  const references = [...new Map(file.evidence.map(item => [`${item.line}:${item.symbol}`, item])).values()]
  const openDetails = (open: boolean) => {
    if (!open || !tokens.length) return
    const styles = getComputedStyle(document.documentElement)
    setValues(Object.fromEntries(tokens.map(({ symbol }) => [symbol, styles.getPropertyValue(symbol).trim()])))
  }
  return <Dialog onOpenChange={openDetails}>
    <DialogTrigger asChild><Button size="sm" variant="ghost">{details}</Button></DialogTrigger>
    <DialogContent closeLabel={close} className="max-h-[80dvh] min-w-0 overflow-y-auto">
      <DialogTitle><bdi dir="ltr" className="break-all font-mono text-platform-label">{file.path}</bdi></DialogTitle>
      <DialogDescription>{note}</DialogDescription>
      <ul data-vitrina-source-details className="grid gap-1">
        {references.map(item => {
          const value = values[item.symbol]
          return <li key={`${item.line}:${item.symbol}`} className="flex flex-wrap items-start gap-x-3 text-platform-caption">
            <code dir="ltr" className="break-all">{item.symbol}:{item.line}</code>
            {value && <span className="flex min-w-0 items-center gap-2">
              {CSS.supports("color", value) && <span aria-hidden className="size-[var(--cv-icon)] shrink-0 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)]" style={{ backgroundColor: value }} />}
              <code dir="ltr" className="break-all text-[var(--cv-fg-muted)]" data-vitrina-token={item.symbol}>{value}</code>
            </span>}
          </li>
        })}
      </ul>
      {[file.sharedModules, file.interactions].filter(list => list.length).map(list => <p dir="ltr" key={list[0]}
        className="break-all font-mono text-platform-caption text-[var(--cv-fg-muted)]">{list.join(" · ")}</p>)}
    </DialogContent>
  </Dialog>
}

export function CodevalancheCoverageGallery() {
  const { t, translator } = useCodevalancheStudioLocalization()
  const { title, note, labels, empty, error } = vitrinaCoverageCopy(translator.locale)
  const { copy } = vitrinaIconCopy(translator.locale)
  const lifecycle = vitrinaLifecycleCopy(translator.locale)
  const previews = {
    "composer-components": labels.composer,
    "conversation-components": vitrinaConversationCopy(translator.locale).title,
    "sidebar-states": t("studio.core.tasks"),
    settings: t("studio.core.settings"),
    windows: vitrinaWindowTitle(translator.locale),
    onboarding: t("studio.onboarding.dialogTitle"),
    "application-updates": lifecycle.updates,
    "workspace-panes": lifecycle.panels,
    "workspace-cards": [t("studio.boards.projects"), t("studio.boards.conversations"), t("studio.remaining.automations")].join(" · "),
    "activity-panel": t("studio.core.activity"),
    "specialized-controls": vitrinaNativeControlsCopy(translator.locale).title,
  }
  const locale = translator.formattingLocale
  const number = useMemo(() => new Intl.NumberFormat(locale), [locale])
  const section = useRef<HTMLElement>(null)
  const [visible, setVisible] = useState(false)
  const [reload, setReload] = useState(0)
  const [inventory, setInventory] = useState<Inventory | null>(null)
  const [failed, setFailed] = useState(false)
  const [query, setQuery] = useState("")
  const [category, setCategory] = useState<Category | "all">("all")
  const [page, setPage] = useState(0)

  useEffect(() => {
    const source = new URLSearchParams(window.location.search).get("source")
    if (source) setQuery(source)
  }, [])

  useEffect(() => {
    if (!section.current) return
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      setVisible(true)
      observer.disconnect()
    })
    observer.observe(section.current)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!visible) return
    const request = new AbortController()
    fetch("/vitrina/coverage.json", { cache: "no-store", signal: request.signal })
      .then(response => {
        if (!response.ok) throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.vitrinaInventoryUnavailable, "Vitrina inventory unavailable")
        return response.json() as Promise<Inventory>
      })
      .then(value => { if (!request.signal.aborted) setInventory(value) })
      .catch(() => { if (!request.signal.aborted) setFailed(true) })
    return () => request.abort()
  }, [visible, reload])

  const matches = useMemo(() => {
    const term = query.trim().toLocaleLowerCase(locale)
    return inventory?.files.filter(file => {
      if (category !== "all" && !file.categories.includes(category)) return false
      return !term || [
        file.path, ...file.routes, ...file.exportedComponents,
        ...file.evidence.map(item => item.symbol),
      ].some(value => value.toLocaleLowerCase(locale).includes(term))
    }) ?? []
  }, [inventory, category, query, locale])
  const pageCount = Math.ceil(matches.length / PAGE_SIZE)

  return (
    <section id="coverage" ref={section} aria-labelledby="vitrina-coverage-title" className="grid min-w-0 scroll-mt-[var(--cv-space-8)] gap-4">
      <header className="grid gap-1">
        <h2 id="vitrina-coverage-title" className="text-platform-title font-semibold">{title}</h2>
        <p className="text-platform-caption text-[var(--cv-fg-muted)]">{note}</p>
      </header>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <SearchField
          aria-label={t("studio.componentCopy.search")}
          placeholder={t("studio.componentCopy.search")}
          clearLabel={t("studio.componentCopy.clearSearch")}
          value={query}
          onValueChange={value => { setQuery(value); setPage(0) }}
        />
        <Select value={category} onValueChange={value => { setCategory(value as typeof category); setPage(0) }}>
          <SelectTrigger size="sm" aria-label={copy.filter}><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{copy.all}</SelectItem>
            {VITRINA_COVERAGE_CATEGORIES.map(key => <SelectItem value={key} key={key}>{labels[key]}</SelectItem>)}
          </SelectContent>
        </Select>
        {inventory && <output className="text-platform-caption text-[var(--cv-fg-muted)]">
          {number.format(matches.length)} / {number.format(inventory.files.length)}
        </output>}
      </div>
      {failed && <div className="flex items-center gap-2">
        <p role="alert">{error}</p>
        <Button size="sm" variant="outline" onClick={() => { setFailed(false); setReload(value => value + 1) }}>{copy.retry}</Button>
      </div>}
      {visible && !failed && !inventory && <p role="status" className="text-platform-caption">{t("studio.core.loading")}</p>}
      {inventory && matches.length === 0 && <p role="status" className="text-platform-caption">{empty}</p>}
      <ul className="grid min-w-0 gap-2">
        {matches.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(file => (
          <Card asChild key={file.path} padding="sm">
            <li data-vitrina-coverage-file={file.path} className="grid gap-1">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <code dir="ltr" className="min-w-0 break-all text-platform-caption font-semibold">{file.path}</code>
                <SourceDetails file={file} close={t("studio.core.close")} details={t("studio.services.details")} note={note} />
              </div>
              <p className="text-platform-caption text-[var(--cv-fg-secondary)]">
                {VITRINA_COVERAGE_CATEGORIES.filter(key => file.categories.includes(key)).map(key => labels[key]).join(" · ")}
              </p>
              {file.routes.length > 0 && <p dir="ltr" className="break-all font-mono text-platform-caption text-[var(--cv-fg-muted)]">{file.routes.join(" · ")}</p>}
              {file.previews.length > 0 && <div className="flex flex-wrap gap-2">
                {file.previews.map(anchor => <Button key={anchor} asChild size="sm" variant="outline">
                  <a href={`#${anchor}`}>{previews[anchor as keyof typeof previews]}</a>
                </Button>)}
              </div>}
            </li>
          </Card>
        ))}
      </ul>
      {pageCount > 1 && <nav className="flex items-center gap-2" aria-label={title}>
        {page > 0 && <Button size="sm" variant="outline" onClick={() => setPage(value => value - 1)}>{copy.previous}</Button>}
        <span className="text-platform-caption" aria-live="polite">{number.format(page + 1)} / {number.format(pageCount)}</span>
        {page < pageCount - 1 && <Button size="sm" variant="outline" onClick={() => setPage(value => value + 1)}>{copy.next}</Button>}
      </nav>}
    </section>
  )
}
