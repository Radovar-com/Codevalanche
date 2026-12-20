"use client"

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react"
import { X } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { formatCodevalancheStudioNumber, translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"

/**
 * Picking several cards in a project's left bar (SPEC-BARA-STANGA "Selection",
 * mockup B5): hover on a card's status icon shows a checkbox in the same slot,
 * Ctrl/Shift+click or "Select" in the ⋯ menu starts it; then every card shows
 * its checkbox there, the title never moves. The bar at the bottom says how
 * many, ✕ (or Esc) ends it, and one button closes them all: they move to
 * Closed, nothing is deleted.
 */
export type CodevalancheStudioProjectSidebarSelection = {
  ids: ReadonlySet<string>
  active: boolean
  toggle(id: string): void
  clear(): void
}

const SelectionContext = createContext<CodevalancheStudioProjectSidebarSelection | null>(null)
export const CodevalancheStudioProjectSidebarSelectionProvider = SelectionContext.Provider

export function useCodevalancheStudioProjectSidebarSelectionState(scope: string): CodevalancheStudioProjectSidebarSelection {
  const [ids, setIds] = useState<ReadonlySet<string>>(() => new Set())
  // Another project starts with nothing picked.
  useEffect(() => { setIds(new Set()) }, [scope])
  const toggle = useCallback((id: string) => setIds(current => {
    const next = new Set(current)
    if (!next.delete(id)) next.add(id)
    return next
  }), [])
  const clear = useCallback(() => setIds(new Set()), [])
  const active = ids.size > 0
  useEffect(() => {
    if (!active) return
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) clear() }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [active, clear])
  return useMemo(() => ({ ids, active, toggle, clear }), [ids, active, toggle, clear])
}

/** This card's part of the selection; null outside a project's list. */
export function useCodevalancheStudioProjectSidebarCardSelection(id: string): { checked: boolean; active: boolean; toggle(): void } | null {
  const selection = useContext(SelectionContext)
  if (!selection) return null
  return { checked: selection.ids.has(id), active: selection.active, toggle: () => selection.toggle(id) }
}

export function CodevalancheStudioProjectSidebarSelectionBar(input: {
  selection: CodevalancheStudioProjectSidebarSelection
  /** Moves the picked cards to Closed; absent where closing is not possible, and then the button is not there. */
  onClose?(ids: readonly string[]): void
}) {
  if (!input.selection.active) return null
  const count = input.selection.ids.size
  return <div className="cv-sb-select-bar" data-testid="sidebar-selection-bar" role="region" aria-label={t("studio.projectSettings.window.barSelected", { count: formatCodevalancheStudioNumber(count) })}>
    <div className="cv-sb-select-bar-head">
      <span className="cv-sb-select-bar-count" data-testid="sidebar-selection-count" aria-live="polite">
        {t("studio.projectSettings.window.barSelected", { count: formatCodevalancheStudioNumber(count) })}</span>
      <Button variant="native" size="unstyled" type="button" data-testid="sidebar-selection-clear" onClick={input.selection.clear}
        className={cn("cv-sb-focus-icon", PLATFORM_FOCUS_RING_INSET_CLASS)} aria-label={t("studio.projectSettings.window.barSelectionClear")}
        title={t("studio.projectSettings.window.barSelectionClear")} aria-keyshortcuts="Escape"><X aria-hidden="true" /></Button>
    </div>
    {input.onClose ? <Button type="button" className="w-full" data-testid="sidebar-selection-close"
      onClick={() => { input.onClose?.([...input.selection.ids]); input.selection.clear() }}>
      {t("studio.projectSettings.window.barCloseSelected")}</Button> : null}
  </div>
}
