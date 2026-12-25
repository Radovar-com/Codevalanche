"use client"

import { useEffect, useLayoutEffect, useReducer, useRef, useState, type ReactNode, type RefObject } from "react"
import { ArrowLeft, ChevronRight } from "@/components/ui/icons"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/ui/screen-states"
import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { formatCodevalancheStudioNumber, translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { groupProjectSidebarCards, nextProjectSidebarGroupWindow, projectSidebarGroupWindow, PROJECT_SIDEBAR_FIRST,
  type ProjectSidebarCard, type ProjectSidebarGroupId } from "./codevalancheStudioProjectSidebarGroupsModel.ts"
import { useCodevalancheStudioSidebarFoldedGroups } from "./codevalancheStudioProjectSidebarFoldedGroups.ts"
import { orderProjectSidebarFlat, type ProjectSidebarView } from "./codevalancheStudioProjectSidebarView.ts"
import type { FocusOptions } from "./CodevalancheStudioSidebarFocusOptions"
import { applyProjectSidebarLayout, isProjectSidebarFrozen, projectSidebarRegroupOffset, settleProjectSidebarLayout, PROJECT_SIDEBAR_REGROUP_MS,
  PROJECT_SIDEBAR_SETTLE_MS, type ProjectSidebarHeldLayout } from "./codevalancheStudioStableTaskGrouping.ts"

const GROUP_LABEL = {
  waiting: "studio.projectSettings.window.barWaiting",
  working: "studio.projectSettings.window.barWorking",
  queued: "studio.projectSettings.window.barQueued",
  done: "studio.projectSettings.window.barDone",
} as const satisfies Record<ProjectSidebarGroupId, string>

export type ProjectSidebarListCard = ProjectSidebarCard<string> & { render(): ReactNode; createdAt?: string | null }

/**
 * The cards as drawn: groups and order hold still while the pointer is over the sidebar or the person
 * acted anywhere in the app in the last few seconds (an approval in the chat included), and regroup once
 * when calm (Maintainer, 13 Nov 2026). Each row's own status stays live. A sort the person just chose is
 * what they are waiting for, so it lets go of the held order at once.
 */
function useStableProjectSidebarCards(cards: readonly ProjectSidebarListCard[], rootRef: RefObject<HTMLDivElement | null>, sortKey: string) {
  const [, rerender] = useReducer((count: number) => count + 1, 0)
  const hovered = useRef(false), lastActionAt = useRef<number | null>(null), held = useRef<ProjectSidebarHeldLayout | null>(null), heldSort = useRef(sortKey)
  const calmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    const root = rootRef.current
    const sidebar = root?.closest<HTMLElement>("[data-testid='sidebar-project-focus']") ?? root
    if (!sidebar) return
    const frozenNow = () => isProjectSidebarFrozen({ hovered: hovered.current, lastActionAt: lastActionAt.current, now: Date.now() })
    const scheduleCalm = () => {
      if (calmTimer.current) clearTimeout(calmTimer.current)
      // The timer itself ends the settle window, so a paused or fixed clock cannot keep the list frozen.
      calmTimer.current = hovered.current ? null : setTimeout(() => { calmTimer.current = null; lastActionAt.current = null; rerender() }, PROJECT_SIDEBAR_SETTLE_MS)
    }
    const act = () => { const was = frozenNow(); lastActionAt.current = Date.now(); scheduleCalm(); if (!was) rerender() }
    const enter = () => { const was = frozenNow(); hovered.current = true; scheduleCalm(); if (!was) rerender() }
    const leave = () => { hovered.current = false; lastActionAt.current = Date.now(); scheduleCalm() }
    sidebar.addEventListener("pointerenter", enter); sidebar.addEventListener("pointerleave", leave)
    document.addEventListener("pointerdown", act, true); document.addEventListener("keydown", act, true)
    // The pointer may already be over the sidebar when the list mounts (or before this effect ran):
    // no pointerenter will come for it, so the list must start held, as if it had entered.
    if (sidebar.matches(":hover")) enter()
    return () => {
      sidebar.removeEventListener("pointerenter", enter); sidebar.removeEventListener("pointerleave", leave)
      document.removeEventListener("pointerdown", act, true); document.removeEventListener("keydown", act, true)
      if (calmTimer.current) clearTimeout(calmTimer.current)
    }
  }, [rootRef])
  const frozen = isProjectSidebarFrozen({ hovered: hovered.current, lastActionAt: lastActionAt.current, now: Date.now() })
  const layout = settleProjectSidebarLayout(heldSort.current === sortKey ? held.current : null, cards, frozen)
  heldSort.current = sortKey
  held.current = layout
  return { cards: applyProjectSidebarLayout(cards, layout), frozen }
}

/**
 * The flat list with the pointer on its rows: a row that arrives above would put another one under the pointer, and the
 * click would open that one. It waits after the others, and takes its place on top once the pointer leaves the rows.
 * The page says where the pointer is: over a row's menu, which is drawn elsewhere, no leave comes. A sort just chosen
 * is what the person waits for, so it does not wait.
 */
function useHeldFlatOrder(sortKey: string) {
  const rows = useRef<HTMLDivElement | null>(null), drawn = useRef<readonly string[]>([]), drawnSort = useRef(sortKey)
  const [, redraw] = useReducer((count: number) => count + 1, 0)
  const hold = <C extends { item: string }>(cards: readonly C[]): readonly C[] => {
    const place = new Map(drawnSort.current === sortKey && rows.current?.matches(":hover") ? drawn.current.map((item, index) => [item, index]) : [])
    const held = place.size ? [...cards].sort((a, b) => (place.get(a.item) ?? place.size) - (place.get(b.item) ?? place.size)) : cards
    drawn.current = held.map(card => card.item); drawnSort.current = sortKey
    return held
  }
  return { hold, rows: { ref: rows, onPointerLeave: redraw } }
}

/** When the list regroups, each row glides from where it was (FLIP, 200 ms); none under reduced motion. */
function useProjectSidebarRegroupGlide(rootRef: RefObject<HTMLDivElement | null>, signature: string) {
  const before = useRef(new Map<string, { top: number }>()), lastSignature = useRef(signature)
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    const base = root.getBoundingClientRect().top
    const now = new Map<string, { top: number }>()
    for (const row of root.querySelectorAll<HTMLElement>("[data-sidebar-row]")) now.set(row.dataset.sidebarRow!, { top: row.getBoundingClientRect().top - base })
    if (signature !== lastSignature.current) {
      const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
      for (const row of root.querySelectorAll<HTMLElement>("[data-sidebar-row]")) {
        const offset = projectSidebarRegroupOffset(before.current.get(row.dataset.sidebarRow!), now.get(row.dataset.sidebarRow!)!, reduced)
        if (offset !== null && typeof row.animate === "function") row.animate([{ transform: `translateY(${offset}px)` }, { transform: "none" }], { duration: PROJECT_SIDEBAR_REGROUP_MS, easing: "ease-out" })
      }
    }
    lastSignature.current = signature
    before.current = now
  })
}

/**
 * A project's conversations in the left bar (SPEC-BARA-STANGA, mockup B1, B8,
 * B10, B11): Waiting on you, Working, Queued, Done; empty groups hidden; each
 * group folds from its title row and shows 5 cards, then 10 more at a time.
 * What the person closed waits behind one "Closed N ›" row at the end.
 */
export function CodevalancheStudioProjectSidebarList(input: {
  workspaceId: string
  cards: readonly ProjectSidebarListCard[]
  /** The conversations are still being read: grey cards of the same size. */
  loading?: ReactNode
  failed?: boolean
  onRetry?(): void
  emptyMessage: string
  /** Grouped by status (default) or one flat list, newest first, that never reorders on status (Maintainer, 13 Nov 2026). */
  view?: ProjectSidebarView
  /** What "Sort by" says; `cards` already come in this order. */
  sort?: Pick<FocusOptions, "sort" | "direction">
}) {
  const { folded, toggle } = useCodevalancheStudioSidebarFoldedGroups(input.workspaceId)
  const [opened, setOpened] = useState<Partial<Record<ProjectSidebarGroupId, number>>>({})
  const [showClosed, setShowClosed] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const sortKey = input.sort ? `${input.sort.sort}:${input.sort.direction}` : ""
  const { cards } = useStableProjectSidebarCards(input.cards, rootRef, sortKey)
  const flat = useHeldFlatOrder(sortKey)
  const byId = new Map(cards.map(card => [card.item, card]))
  const { groups, closed } = groupProjectSidebarCards(cards)
  useProjectSidebarRegroupGlide(rootRef, groups.map(group => `${group.id}:${group.items.join(",")}`).join("|"))
  const render = (id: string) => <div key={id} data-sidebar-row={id}>{byId.get(id)?.render()}</div>

  if (input.failed) return <div data-testid="sidebar-project-list-failed" className="px-1 pt-1">
    <Banner tone="danger" actionPlacement="end" title={t("studio.projectSettings.window.barLoadFailed")}
      action={input.onRetry ? <Button type="button" variant="outline" size="sm" onClick={input.onRetry}>{t("studio.core.tryAgain")}</Button> : undefined} />
  </div>
  if (input.loading) return <>{input.loading}</>

  if (showClosed && closed.length) return <section data-testid="sidebar-project-closed" aria-label={t("studio.projectSettings.window.barClosed")}>
    <Button variant="native" size="unstyled" type="button" data-testid="sidebar-project-closed-back" onClick={() => setShowClosed(false)}
      className={cn("cv-sb-group-head", PLATFORM_FOCUS_RING_INSET_CLASS)} aria-label={t("studio.projectSettings.window.barBack")}>
      <ArrowLeft aria-hidden="true" className="cv-sb-group-back" />
      <span className="cv-sb-group-title">{t("studio.projectSettings.window.barClosed")}</span>
      <span className="cv-sb-group-count">{formatCodevalancheStudioNumber(closed.length)}</span>
    </Button>
    <div className="cv-sb-cards cv-sb-cards--compact">{closed.map(render)}</div>
  </section>

  if (input.view === "flat") {
    const openCards = cards.filter(card => !card.closed)
    // The list's own order waits only for a pointer on its rows: a new task is on top at once. Another sort takes the order the cards came in.
    const open = flat.hold(!input.sort || (input.sort.sort === "created" && input.sort.direction === "desc") ? orderProjectSidebarFlat(openCards) : openCards)
    return <div ref={rootRef} data-testid="sidebar-project-list" data-view="flat">
      {open.length === 0 ? <EmptyState variant="inline" as="div" className="cv-sb-empty" message={input.emptyMessage} />
        : <div data-testid="sidebar-project-flat" {...flat.rows} className="cv-sb-cards cv-sb-cards--compact">{open.map(card => render(card.item))}</div>}
      {closed.length ? <Button variant="native" size="unstyled" type="button" data-testid="sidebar-project-closed-row"
        className={cn("cv-sb-group-head cv-sb-closed-row", PLATFORM_FOCUS_RING_INSET_CLASS)} onClick={() => setShowClosed(true)}>
        <span className="cv-sb-group-title">{t("studio.projectSettings.window.barClosed")}</span>
        <span className="cv-sb-group-count">{formatCodevalancheStudioNumber(closed.length)}</span>
        <ChevronRight aria-hidden="true" className="cv-sb-group-chevron" />
      </Button> : null}
    </div>
  }

  return <div ref={rootRef} data-testid="sidebar-project-list">
    {groups.length === 0 ? <EmptyState variant="inline" as="div" className="cv-sb-empty" message={input.emptyMessage} /> : null}
    {groups.map(group => {
      const isFolded = folded.has(group.id)
      const window = projectSidebarGroupWindow(group.id, group.items.length, opened[group.id] ?? PROJECT_SIDEBAR_FIRST)
      return <section key={group.id} className="cv-sb-group" data-testid={`sidebar-group-${group.id}`} data-folded={isFolded ? "" : undefined}>
        <Button variant="native" size="unstyled" type="button" aria-expanded={!isFolded} data-testid={`sidebar-group-${group.id}-toggle`}
          className={cn("cv-sb-group-head", PLATFORM_FOCUS_RING_INSET_CLASS)} onClick={() => toggle(group.id)}>
          <span className="cv-sb-group-title">{t(GROUP_LABEL[group.id])}</span>
          <span className="cv-sb-group-count">{formatCodevalancheStudioNumber(group.items.length)}</span>
          <ChevronRight aria-hidden="true" className="cv-sb-group-chevron" />
        </Button>
        {isFolded ? null : <>
          <div className="cv-sb-cards cv-sb-cards--compact">{group.items.slice(0, window.visible).map(render)}</div>
          {window.more !== null || window.less ? <div className="cv-sb-group-more">
            {window.more !== null ? <Button variant="native" size="unstyled" type="button" data-testid={`sidebar-group-${group.id}-more`}
              className={cn("cv-sb-group-more-link", PLATFORM_FOCUS_RING_INSET_CLASS)}
              onClick={() => setOpened(current => ({ ...current, [group.id]: nextProjectSidebarGroupWindow(window.visible, group.items.length) }))}>
              {t("studio.projectSettings.window.barShowMore", { count: formatCodevalancheStudioNumber(window.more) })}</Button> : null}
            {window.less ? <Button variant="native" size="unstyled" type="button" data-testid={`sidebar-group-${group.id}-less`}
              className={cn("cv-sb-group-more-link", PLATFORM_FOCUS_RING_INSET_CLASS)}
              onClick={() => setOpened(current => ({ ...current, [group.id]: PROJECT_SIDEBAR_FIRST }))}>
              {t("studio.projectSettings.window.barShowLess")}</Button> : null}
          </div> : null}
        </>}
      </section>
    })}
    {closed.length ? <Button variant="native" size="unstyled" type="button" data-testid="sidebar-project-closed-row"
      className={cn("cv-sb-group-head cv-sb-closed-row", PLATFORM_FOCUS_RING_INSET_CLASS)} onClick={() => setShowClosed(true)}>
      <span className="cv-sb-group-title">{t("studio.projectSettings.window.barClosed")}</span>
      <span className="cv-sb-group-count">{formatCodevalancheStudioNumber(closed.length)}</span>
      <ChevronRight aria-hidden="true" className="cv-sb-group-chevron" />
    </Button> : null}
  </div>
}
