"use client"

import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react"
import { House as Home, MessageSquare, X } from "@/components/ui/icons"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { CODEVALANCHE_STUDIO_PROJECT_TAB_CHORDS } from "./codevalancheStudioDesktopMenuLayout.ts"
import { matchesCodevalancheProjectSearch } from "./codevalancheStudioProjectPickerModel.ts"
import { CodevalancheStudioProjectIcon } from "./CodevalancheStudioProjectIcon"
import { Button } from "@/components/ui/button"
import { SearchField } from "@/components/ui/search-field"
import { Card, CardDescription } from "@/components/ui/card"
import { Kbd } from "@/components/ui/kbd"
import { BlankSlate } from "@/components/ui/blank-slate"

export type CodevalancheStudioProjectTabListRow = {
  id: string
  name: string
  active: boolean
  home: boolean
  task?: boolean
  mark: ReactNode
}

/** The list behind the window icon, as Figma's: search, what is open, what was closed. */
export function CodevalancheStudioProjectTabList(input: {
  open: readonly CodevalancheStudioProjectTabListRow[]
  closed: readonly { id: string; name: string; task?: boolean }[]
  onSelect: (id: string) => void
  onClose: (id: string) => void
  onReopen: (id: string) => void
}) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const [search, setSearch] = useState("")
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => inputRef.current?.focus(), [])
  // The sidebar folding rule: "scoala" finds "Școala", "izmir" finds "İzmir".
  const matches = (name: string) => matchesCodevalancheProjectSearch(name, search)
  const open = input.open.filter((row) => matches(row.name))
  const closed = input.closed.filter((row) => matches(row.name))
  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
    const rows = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-tab-row]") ?? [])]
    const next = rows[rows.indexOf(document.activeElement as HTMLElement) + (event.key === "ArrowDown" ? 1 : -1)]
    event.preventDefault()
    if (next) next.focus()
    else if (event.key === "ArrowUp") inputRef.current?.focus()
  }
  const activate = () => {
    if (open[0]) input.onSelect(open[0].id)
    else if (closed[0]) input.onReopen(closed[0].id)
  }
  return (
    <Card padding="sm" className="cv-tabs-list absolute end-0 top-[calc(100%+var(--cv-space-1))] z-[var(--cv-layer-popover)] flex max-h-[min(560px,calc(100dvh-72px))] w-[min(calc(var(--cv-u)*340),calc(100vw-32px))] flex-col gap-2" data-testid="project-tab-list" onKeyDown={moveFocus}>
      <div className="flex items-center gap-2">
        <SearchField ref={inputRef} size="sm" className="min-w-0 flex-1" data-testid="project-tab-list-search" value={search} placeholder={studioT("studio.projectTabs.searchTabs")}
          aria-label={studioT("studio.projectTabs.searchTabs")} onValueChange={setSearch}
          onKeyDown={(event) => { if (event.key === "Enter") activate() }} />
        <Kbd className="shrink-0">{CODEVALANCHE_STUDIO_PROJECT_TAB_CHORDS.list}</Kbd>
      </div>
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto" ref={listRef}>
        {open.length ? <CardDescription as="span" className="px-2 py-1">{studioT("studio.projectTabs.openTabs")}</CardDescription> : null}
        {open.map((row) => (
          <div key={row.id} className="group flex min-w-0 items-center gap-1" data-active={row.active || undefined}>
            <Button variant={row.active ? "secondary" : "ghost"} type="button" className="min-w-0 flex-1 justify-start gap-2" data-tab-row data-testid="project-tab-list-row" onClick={() => input.onSelect(row.id)}>
              {row.home ? <Home aria-hidden className="cv-tab-home-icon" /> : row.task ? <MessageSquare aria-hidden className="cv-tab-home-icon" /> : <CodevalancheStudioProjectIcon workspaceId={row.id} size={18} fallbackName={row.name} />}
              <span className="min-w-0 flex-1 truncate text-start">{row.name}</span>
              {row.mark}
            </Button>
            {row.home ? null : <Button variant="ghost" size="icon-sm" type="button" className="shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(pointer:coarse)]:opacity-100" title={studioT("studio.projectTabs.closeTab")} aria-label={studioT("studio.projectTabs.closeTab")}
              onClick={() => input.onClose(row.id)}><X aria-hidden /></Button>}
          </div>
        ))}
        {closed.length ? <CardDescription as="span" className="px-2 py-1" data-testid="project-tab-list-closed">{studioT("studio.projectTabs.recentlyClosed")}</CardDescription> : null}
        {closed.map((row) => (
          <div key={row.id} className="flex min-w-0 items-center">
            <Button variant="ghost" type="button" className="min-w-0 flex-1 justify-start gap-2" data-tab-row data-testid="project-tab-list-closed-row" onClick={() => input.onReopen(row.id)}>
              {row.task ? <MessageSquare aria-hidden className="cv-tab-home-icon" /> : <CodevalancheStudioProjectIcon workspaceId={row.id} size={18} fallbackName={row.name} />}
              <span className="min-w-0 flex-1 truncate text-start">{row.name}</span>
            </Button>
          </div>
        ))}
        {!open.length && !closed.length ? <BlankSlate size="sm" title={studioT("studio.projectTabs.noTabsFound")} /> : null}
      </div>
    </Card>
  )
}
