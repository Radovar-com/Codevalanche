"use client"

import { useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import { ArrowDown, ArrowUp, ArrowUpDown, ChartColumn, Table } from "@/components/ui/icons"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { SearchField } from "@/components/ui/search-field"
import { translateCodevalancheStudio as t, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { barRange, readArtifactTable, visibleArtifactRows, type ArtifactSort } from "./codevalancheStudioArtifactSeries.ts"

export function CodevalancheStudioArtifactTable({ content, path }: { content: string; path: string }) {
  const { translator } = useCodevalancheStudioLocalization()
  const view = useMemo(() => readArtifactTable(content, path), [content, path])
  const [sort, setSort] = useState<ArtifactSort>(null)
  const [query, setQuery] = useState("")
  const [display, setDisplay] = useState<{ mode: "table" | "chart"; metric: number }>({ mode: "table", metric: -1 })
  const { metric } = display
  const { measures, headers } = view
  const series = measures.includes(metric) ? metric : measures[0]
  const plotting = display.mode === "chart" && series !== undefined
  const label = useMemo(() => headers.findIndex((_, i) => !measures.includes(i) && view.rows.some(row => row.cells[i].trim())), [view, headers, measures])
  const rows = useMemo(() => visibleArtifactRows(view, query, sort, translator.formattingLocale), [view, query, sort, translator.formattingLocale])
  const values = plotting ? rows.map(row => row.numbers[series]).filter(v => v !== null) : []

  function sortBy(column: number) {
    const numeric = measures.includes(column)
    setSort(prev => prev?.column !== column ? { column, descending: numeric }
      : prev.descending === numeric ? { column, descending: !numeric } : null)
  }

  return <section className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 p-3 text-platform-caption text-[var(--ui-text-primary)]">
    <div className="flex items-center gap-2">
      <div className="min-w-0 flex-1">
        <SearchField size="sm" value={query} onValueChange={setQuery} placeholder={t("studio.remaining.search")}
          aria-label={t("studio.remaining.search")} clearLabel={t("studio.componentCopy.clearSearch")} />
      </div>
      <span role="status" className="shrink-0 tabular-nums text-[var(--ui-text-muted)]">{rows.length} / {view.rows.length}</span>
      {measures.length > 0 && <div role="group" aria-label={t("studio.artifacts.view")} className="flex rounded-[var(--ui-radius-md)] bg-[var(--ui-bg-muted)] p-0.5">
        {[{ name: t("studio.message.table.region"), Icon: Table, bars: false }, { name: t("studio.message.diagramView"), Icon: ChartColumn, bars: true }].map(({ name, Icon, bars }) =>
          <Button key={name} title={name} aria-label={name} aria-pressed={plotting === bars} onClick={() => setDisplay(current => ({ ...current, mode: bars ? "chart" : "table" }))} size="unstyled" variant="unstyled"
            className="grid h-7 w-8 place-items-center rounded-[var(--cv-radius-control)] text-[var(--ui-text-muted)] hover:text-[var(--ui-text-primary)] aria-pressed:bg-[var(--ui-bg-surface)] aria-pressed:text-[var(--ui-text-primary)] aria-pressed:shadow-xs">
            <Icon aria-hidden className="size-4" />
          </Button>)}
      </div>}
    </div>
    {view.truncated && <p className="text-[var(--ui-text-muted)]">{t("studio.artifacts.tableLimit")}</p>}
    {plotting && <div className="flex items-center gap-2">
      {measures.length === 1 ? <strong className="flex-1 truncate font-medium">{headers[series]}</strong> :
        <Select value={String(series)} onValueChange={value => setDisplay({ mode: "chart", metric: Number(value) })}>
          <SelectTrigger aria-label={t("studio.artifacts.view")} size="sm" presentation="caption" className="min-w-0 flex-1"><SelectValue /></SelectTrigger>
          <SelectContent>
            {measures.map(index => <SelectItem key={index} value={String(index)}>{headers[index]}</SelectItem>)}
          </SelectContent>
        </Select>}
      <Button size="icon" variant="ghost" title={t("studio.core.sortBy") + " " + headers[series]} onClick={() => sortBy(series)} aria-label={t("studio.core.sortBy") + " " + headers[series]}>
        {sort?.column !== series ? <ArrowUpDown /> : sort.descending ? <ArrowDown /> : <ArrowUp />}
      </Button>
    </div>}
    <div className="min-h-0 overflow-auto rounded-[var(--ui-radius-lg)] border border-[var(--ui-border-subtle)]">
      {plotting ? <ol aria-label={headers[series]} className="space-y-1 px-2 py-3">
        {rows.map(row => {
          const value = row.numbers[series]
          const bar = barRange(values, value ?? 0)
          const name = row.cells[label] || "#" + (row.index + 1)
          return <li key={row.index} className="grid cv-artifact-series items-center gap-2 rounded-[var(--ui-radius-md)] px-2 py-2 hover:bg-[var(--ui-bg-muted)]">
            <span className="truncate" title={name}>{name}</span>
            <span aria-hidden className="relative h-3 rounded-sm bg-[var(--ui-bg-muted)]">
              <svg className="absolute inset-0 size-full overflow-visible">
                <rect x={bar.zero + "%"} y="-4" width="1" height="calc(100% + 8px)" fill="var(--ui-border-strong)" />
                <rect x={bar.start + "%"} width={bar.width + "%"} height="100%" rx="var(--radius-sm)" fill="var(--ui-brand-accent)" />
              </svg>
            </span>
            <strong className="text-end font-medium tabular-nums [overflow-wrap:anywhere]">{value === null ? "—" : row.cells[series]}</strong>
          </li>
        })}
      </ol> : <table aria-label={t("studio.message.table.region")} className="w-full border-separate border-spacing-0 text-start">
        <thead className="sticky top-0 bg-[var(--ui-bg-muted)]"><tr>{headers.map((header, i) => {
          const ordered = sort?.column === i
          const Icon = ordered ? sort.descending ? ArrowDown : ArrowUp : ArrowUpDown
          return <th scope="col" key={i} aria-sort={ordered ? sort.descending ? "descending" : "ascending" : "none"}>
            <Button size="unstyled" variant="unstyled" onClick={() => sortBy(i)} className={`flex w-full items-center justify-start gap-2 whitespace-nowrap px-3 py-2.5 font-medium ${measures.includes(i) ? "flex-row-reverse" : ""}`}>
              {header}<Icon aria-hidden className={ordered ? "size-3.5 text-[var(--ui-brand-accent)]" : "size-3.5 text-[var(--ui-text-muted)]"} />
            </Button>
          </th>
        })}</tr></thead>
        <tbody>{rows.map(row => <tr key={row.index} className="hover:bg-[var(--ui-bg-muted)]">
          {row.cells.map((cell, i) => <td key={i} className={`max-w-96 border-t border-[var(--ui-border-subtle)] px-3 py-2.5 whitespace-pre-wrap [overflow-wrap:anywhere] ${measures.includes(i) ? "text-end tabular-nums" : "text-start"}`}>{cell}</td>)}
        </tr>)}</tbody>
      </table>}
      {!rows.length && <p className="p-5 text-center text-[var(--ui-text-muted)]">{t("studio.artifacts.noMatch")}</p>}
    </div>
  </section>
}
