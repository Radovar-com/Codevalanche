"use client"

import { useState } from "react"
import { Filter  } from "@/components/ui/icons"
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuCheckboxItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes"
import { Button } from "@/components/ui/button"
import type { ProjectSidebarView } from "./codevalancheStudioProjectSidebarView.ts"
import { readCodevalancheStudioSidebarFocusSort, writeCodevalancheStudioSidebarFocusSort, type FocusOptions } from "./codevalancheStudioSidebarFocusSort.ts"

export type { FocusOptions }
export function useFocusOptions(scope: string, defaultSort: FocusOptions["sort"]) {
  const [byScope, setByScope] = useState(readCodevalancheStudioSidebarFocusSort)
  const options: FocusOptions = byScope[scope] ?? { sort: defaultSort, direction: "desc", metadata: true }
  const update = (patch: Partial<FocusOptions>) => {
    const next = { ...options, ...patch }
    setByScope(current => ({ ...current, [scope]: next }))
    writeCodevalancheStudioSidebarFocusSort(scope, next)
  }
  return { options, update }
}
export function sortFocusConversations<T extends CodevalancheWorkspaceConversationSummary>(rows: T[], options: FocusOptions): T[] {
  return [...rows].sort((a, b) => {
    const left = options.sort === "name" ? a.title : options.sort === "created" ? a.createdAt : a.updatedAt
    const right = options.sort === "name" ? b.title : options.sort === "created" ? b.createdAt : b.updatedAt
    const result = (left ?? "").localeCompare(right ?? "", undefined, { sensitivity: "base", numeric: true })
    return (options.direction === "asc" ? result : -result) || a.id.localeCompare(b.id)
  })
}
/** A sort other than the list's own stays visible, with a blue dot (SPEC-BARA-STANGA "Layout" 3). */
const isFocusOptionsSortChanged = (options: FocusOptions, defaultSort: FocusOptions["sort"]) => options.sort !== defaultSort || options.direction !== "desc"

export function CodevalancheStudioSidebarFocusOptions({ options, update, defaultSort, view }: { options: FocusOptions; update: (patch: Partial<FocusOptions>) => void; defaultSort?: FocusOptions["sort"]
  /** A project's task list: grouped by status or one fixed list (Maintainer, 13 Nov 2026). */
  view?: { value: ProjectSidebarView; onChange(view: ProjectSidebarView): void } }) {
  const changed = defaultSort !== undefined && isFocusOptionsSortChanged(options, defaultSort)
  return <DropdownMenu><DropdownMenuTrigger asChild><Button variant="native" size="unstyled" type="button" className="cv-sb-focus-icon cv-sb-focus-filter" data-sort-changed={changed ? "" : undefined}
    data-testid="sidebar-focus-sort" aria-label={changed ? `${t("studio.core.filterAndSort")} · ${t("studio.projectSettings.window.barSortChanged")}` : t("studio.core.filterAndSort")} title={t("studio.core.filterAndSort")}>
    <Filter aria-hidden="true" />{changed ? <span className="cv-sb-focus-filter-dot" data-testid="sidebar-focus-sort-dot" aria-hidden="true" /> : null}</Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="min-w-48">
      {view ? <><DropdownMenuLabel>{t("studio.focusView.title")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={view.value} onValueChange={value => view.onChange(value as ProjectSidebarView)}>
          <DropdownMenuRadioItem onSelect={event => event.preventDefault()} value="grouped" data-testid="sidebar-focus-view-grouped">{t("studio.focusView.grouped")}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem onSelect={event => event.preventDefault()} value="flat" data-testid="sidebar-focus-view-flat">{t("studio.focusView.flat")}</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup><DropdownMenuSeparator /></> : null}
      <DropdownMenuLabel>{t("studio.core.sortBy")}</DropdownMenuLabel>
      <DropdownMenuRadioGroup value={options.sort} onValueChange={value => update({ sort: value as FocusOptions["sort"] })}>
        <DropdownMenuRadioItem onSelect={event => event.preventDefault()} value="updated">{t("studio.focusSort.updated")}</DropdownMenuRadioItem>
        <DropdownMenuRadioItem onSelect={event => event.preventDefault()} value="created">{t("studio.focusSort.created")}</DropdownMenuRadioItem>
        <DropdownMenuRadioItem onSelect={event => event.preventDefault()} value="name">{t("studio.focusSort.name")}</DropdownMenuRadioItem>
      </DropdownMenuRadioGroup><DropdownMenuSeparator />
      <DropdownMenuRadioGroup value={options.direction} onValueChange={value => update({ direction: value as FocusOptions["direction"] })}>
        <DropdownMenuRadioItem onSelect={event => event.preventDefault()} value="desc">{t("studio.focusSort.descending")}</DropdownMenuRadioItem>
        <DropdownMenuRadioItem onSelect={event => event.preventDefault()} value="asc">{t("studio.focusSort.ascending")}</DropdownMenuRadioItem>
      </DropdownMenuRadioGroup><DropdownMenuSeparator />
      <DropdownMenuCheckboxItem checked={options.metadata} onSelect={event => event.preventDefault()} onCheckedChange={checked => update({ metadata: checked === true })}>{t("studio.focusSort.metadata")}</DropdownMenuCheckboxItem>
    </DropdownMenuContent></DropdownMenu>
}
