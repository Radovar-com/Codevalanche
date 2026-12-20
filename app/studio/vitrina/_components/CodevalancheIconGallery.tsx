"use client"

import { useEffect, useMemo, useState } from "react"
import { Check, Copy, ICON_CATEGORIES, ICON_REGISTRY, PROJECT_ICON_NAMES, projectIconEntry, useCodevalancheProjectLucideCatalog, type IconCategory, type IconEntry, type IconSize } from "@/components/ui/icons"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { SearchField } from "@/components/ui/search-field"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { CodevalancheIconComparisonPanel } from "./CodevalancheIconComparisonPanel"
import usage from "./icon-usage.generated.json"

const DEFAULT_ENTRIES: readonly IconEntry[] = Object.values(ICON_REGISTRY).sort((a, b) => a.name.localeCompare(b.name))
const SIZE_OPTIONS = [
  { value: "sm", label: "14 px" }, { value: "md", label: "16 px" }, { value: "lg", label: "20 px" },
] as const
const VIEW_OPTIONS = [
  { value: "catalog", label: "Catalog" },
  { value: "compare", label: "Compare A · B · C · D" },
  { value: "assets", label: "Brands & Native" },
] as const
const PAGE_SIZE = 72
const USAGE: Readonly<Partial<Record<string, readonly string[]>>> = usage
type CategoryFilter = "all" | "project" | IconCategory
type GalleryView = (typeof VIEW_OPTIONS)[number]["value"]

export type IconGalleryCopy = {
  title: string
  search: string
  clear: string
  size: string
  filter: string
  all: string
  light: string
  dark: string
  copy: string
  copied: string
  copyFailed: string
  empty: string
  next: string
  previous: string
  project: string
  loadError: string
  retry: string
  loading: string
  files: string
  close: string
}

const normalize = (text: string) => text.toLowerCase().replace(/[\s_-]+/gu, "")

export function CodevalancheIconGallery({ copy, categories, locale }: {
  copy: IconGalleryCopy
  categories: Record<IconCategory, string>
  locale?: string
}) {
  const [query, setQuery] = useState("")
  const [view, setView] = useState<GalleryView>("catalog")
  const [category, setCategory] = useState<CategoryFilter>("all")
  const [size, setSize] = useState<IconSize>("md")
  const [page, setPage] = useState(0)
  const [usageName, setUsageName] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [copyFailed, setCopyFailed] = useState(false)
  const projects = useCodevalancheProjectLucideCatalog(category === "project")
  const number = useMemo(() => new Intl.NumberFormat(locale), [locale])

  useEffect(() => {
    if (copied === null && !copyFailed) return
    const timeout = setTimeout(() => { setCopied(null); setCopyFailed(false) }, 1700)
    return () => clearTimeout(timeout)
  }, [copied, copyFailed])

  const term = normalize(query)
  const canonicalGroups = ICON_CATEGORIES.flatMap(group => {
    if (category !== "all" && category !== group) return []
    const entries = DEFAULT_ENTRIES.filter(icon => icon.category === group
      && (!term || normalize(icon.name).includes(term) || normalize(icon.notes).includes(term)))
    return entries.length ? [{ name: group, label: categories[group], entries }] : []
  })
  const projectEntries = useMemo(() => {
    if (category !== "project" || !projects.catalog) return []
    const entries = new Map<string, { entry: IconEntry; slug: string }>()
    for (const slug of PROJECT_ICON_NAMES) {
      if (term && !normalize(slug).includes(term)) continue
      const entry = projectIconEntry(slug, projects.catalog)
      if (entry && !entries.has(entry.name)) entries.set(entry.name, { entry, slug })
    }
    return [...entries.values()]
  }, [category, projects.catalog, term])

  const total = category === "project" ? projectEntries.length : canonicalGroups.reduce((sum, group) => sum + group.entries.length, 0)
  const visibleProjectEntries = projectEntries.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)

  async function copyIcon(entry: IconEntry, projectName?: string) {
    const text = Object.hasOwn(ICON_REGISTRY, entry.name)
      ? 'import { ' + entry.name + ' } from "@/components/ui/icons"'
      : 'import { ProjectIcon } from "@/components/ui/icons"\n\n<ProjectIcon name="' + projectName + '" />'
    try {
      await navigator.clipboard.writeText(text)
      setCopyFailed(false)
      setCopied(entry.name)
    } catch {
      setCopied(null)
      setCopyFailed(true)
    }
  }

  function tile(icon: IconEntry, projectName?: string) {
    const Glyph = icon.component
    const files = USAGE[icon.name] ?? []
    const count = number.format(files.length)
    const usageLabel = copy.files + " · " + count + " · " + icon.name
    const justCopied = copied === icon.name
    return (
      <li key={icon.name} data-gallery-icon={icon.name} className="min-w-0 overflow-hidden rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)]">
        <div className="grid grid-cols-2">
          <div data-preview-tone="light" aria-hidden className="cv-icon-preview-light grid h-10 place-items-center"><Glyph size={size} /></div>
          <div data-preview-tone="dark" aria-hidden className="cv-icon-preview-dark grid h-10 place-items-center"><Glyph size={size} /></div>
        </div>
        <div className="flex min-w-0 items-center">
        <Button type="button" variant="native" size="unstyled"
          className="flex min-h-8 min-w-0 flex-1 items-center gap-2 px-2 py-1 text-start hover:bg-[var(--cv-surface-hover)]"
          aria-label={(justCopied ? copy.copied : copy.copy) + " · " + icon.name}
          title={icon.name}
          onClick={() => { void copyIcon(icon, projectName) }}>
          <span className="min-w-0 flex-1 truncate font-mono text-platform-caption">{icon.name}</span>

          {justCopied ? <Check size="sm" className="text-[var(--cv-success)]" /> : <Copy size="sm" className="text-[var(--cv-fg-muted)]" />}
        </Button>
        {category !== "project" ? <Button variant="ghost" size="xs" type="button"
          className="me-1 shrink-0 tabular-nums" aria-label={usageLabel} title={usageLabel}
          onClick={() => setUsageName(icon.name)}>{count}</Button> : null}
        </div>
      </li>
    )
  }

  const grid = "grid grid-cols-[repeat(auto-fill,minmax(min(100%,10rem),1fr))] gap-2"
  return (
    <section id="icons" aria-labelledby="icon-gallery-title" className="grid min-h-[calc(100dvh-var(--cv-control-lg)*3)] scroll-mt-[calc(var(--cv-control-lg)*2)] content-start gap-3">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 id="icon-gallery-title" className="text-platform-title-sm font-semibold">{copy.title}</h2>
          <span className="text-platform-caption tabular-nums text-[var(--cv-fg-muted)]">
            {number.format(DEFAULT_ENTRIES.length)} UI · 100% @/components/ui/icons
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-platform-caption">
          <SegmentedControl ariaLabel="Icon view" value={view} onValueChange={setView} options={VIEW_OPTIONS} />
          {view === "catalog" ? (
            <>
              <span className="cv-icon-preview-light rounded-[var(--cv-radius-control)] px-2 py-1">{copy.light}</span>
              <span className="cv-icon-preview-dark rounded-[var(--cv-radius-control)] px-2 py-1">{copy.dark}</span>
            </>
          ) : null}
        </div>
      </header>
      <div className="flex flex-wrap items-center gap-2">
        <SearchField aria-label={copy.search} placeholder={copy.search} clearLabel={copy.clear} value={query}
          onValueChange={value => { setQuery(value); setPage(0) }} className="min-w-48 flex-1" />
        {view !== "assets" ? (
          <Select value={category} onValueChange={value => { setCategory(value as CategoryFilter); setPage(0) }}>
            <SelectTrigger aria-label={copy.filter} className="min-w-40"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{copy.all}</SelectItem>
              {ICON_CATEGORIES.map(group => <SelectItem key={group} value={group}>{categories[group]}</SelectItem>)}
              {view === "catalog" ? <SelectItem value="project">{copy.project}</SelectItem> : null}
            </SelectContent>
          </Select>
        ) : null}
        <SegmentedControl ariaLabel={copy.size} value={size} onValueChange={setSize} options={SIZE_OPTIONS} />
      </div>
      <span role="status" className="sr-only">{copyFailed ? copy.copyFailed : copied ? copy.copied : total ? number.format(total) : ""}</span>
      {view !== "catalog" ? (
        <CodevalancheIconComparisonPanel
          mode={view}
          query={query}
          category={category}
          size={size}
          usage={USAGE}
          onOpenUsage={setUsageName}
          locale={locale}
          copy={copy}
        />
      ) : category === "project" ? (
        <div className="grid gap-3">
          {projects.loading ? <span className="flex items-center gap-2 text-platform-caption"><Spinner />{copy.loading}</span> : null}
          {projects.failed ? <div className="flex items-center gap-2"><p>{copy.loadError}</p><Button size="sm" variant="outline" onClick={projects.retry}>{copy.retry}</Button></div> : null}
          {projects.catalog && !total ? <p className="text-platform-caption text-[var(--cv-fg-muted)]">{copy.empty}</p> : null}
          <ul className={grid}>{visibleProjectEntries.map(({ entry, slug }) => tile(entry, slug))}</ul>
          {total > PAGE_SIZE ? <div className="flex items-center gap-2">
            {page > 0 ? <Button size="sm" variant="outline" onClick={() => setPage(page - 1)}>{copy.previous}</Button> : null}
            <span className="text-platform-caption tabular-nums">{number.format(page + 1)} / {number.format(Math.ceil(total / PAGE_SIZE))}</span>
            {(page + 1) * PAGE_SIZE < total ? <Button size="sm" variant="outline" onClick={() => setPage(page + 1)}>{copy.next}</Button> : null}
          </div> : null}
        </div>
      ) : canonicalGroups.map(group => (
        <div key={group.name} className="grid gap-2">
          <h3 className="text-platform-label font-semibold">{group.label} <span className="font-normal tabular-nums text-[var(--cv-fg-muted)]">{number.format(group.entries.length)}</span></h3>
          <ul className={grid}>{group.entries.map(icon => tile(icon))}</ul>
        </div>
      ))}
      <Dialog open={usageName !== null} onOpenChange={open => { if (!open) setUsageName(null) }}>
        <DialogContent closeLabel={copy.close}>
          <DialogHeader>
            <DialogTitle>{usageName}</DialogTitle>
            <DialogDescription>{copy.files} · {number.format(USAGE[usageName ?? ""]?.length ?? 0)}</DialogDescription>
          </DialogHeader>
          <ul className="grid max-h-72 gap-1 overflow-auto font-mono text-platform-caption">
            {(USAGE[usageName ?? ""] ?? []).map(file => <li key={file} className="break-all">{file}</li>)}
          </ul>
        </DialogContent>
      </Dialog>
      {view === "catalog" && category !== "project" && !canonicalGroups.length ? <p className="text-platform-caption text-[var(--cv-fg-muted)]">{copy.empty}</p> : null}
    </section>
  )
}
