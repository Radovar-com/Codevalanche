"use client"

import { ArrowDown, ArrowUp, Files, Gamepad2, LayoutGrid, MessagesSquare, RotateCcw, Workflow } from "@/components/ui/icons"
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react"
import { ARCADE_NAME } from "@/lib/localization/arcade/names.ts"
import { Button } from "@/components/ui/button"
import * as ContextMenu from "@/components/ui/context-menu"
import { PLATFORM_OVERLAY_COMPACT_CONTENT_CLASS, PLATFORM_OVERLAY_COMPACT_ITEM_CLASS, PLATFORM_OVERLAY_CONTENT_CLASS } from "@/lib/ui/overlay-styles"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import { CodevalancheArcadeLauncher } from "./CodevalancheArcadeGate"
import { useCodevalancheStudioProjectStatuses } from "./CodevalancheStudioProjectTabBar"
import { CodevalancheStudioProjectIcon } from "./CodevalancheStudioProjectIcon"
import { showCodevalancheStudioHomeBoard, type CodevalancheStudioHomeBoard } from "./codevalancheStudioHomeBoardsStore.ts"
import { CODEVALANCHE_STUDIO_RAIL_SECTIONS, type CodevalancheStudioRailSection } from "./codevalancheStudioBoardViewFormat.ts"
import { useCodevalancheStudioRailOrder, writeCodevalancheStudioRailOrder } from "./codevalancheStudioBoardViewPreference.ts"
import { warmCodevalancheStudioSection } from "./codevalancheStudioSectionCode.ts"
import { countCodevalancheStudioProjectTabsWaiting } from "./codevalancheStudioProjectTabsModel.ts"

const destinations = {
  projects: ["studio.boards.projects", LayoutGrid],
  conversations: ["studio.boards.conversations", MessagesSquare],
  pages: ["studio.artifacts.pages", Files],
  arcade: [null, Gamepad2],
  automations: ["studio.sidebar.automations", Workflow],
} as const

/** The sections, in the person's own order: dragged, moved with Alt and an arrow, or from the right-click menu. */
function RailSections({ board, waiting, labelWithWaiting }: {
  board: CodevalancheStudioHomeBoard | null
  waiting: number
  labelWithWaiting: (label: string, count: number) => string
}) {
  const { t } = useCodevalancheStudioLocalization()
  const order = useCodevalancheStudioRailOrder()
  const root = useRef<HTMLDivElement>(null)
  const press = useRef<{ id: CodevalancheStudioRailSection; pointer: number; y: number; tops: number[]; zoom: number; started: boolean } | null>(null)
  const swallowClick = useRef(false)
  const refocus = useRef<CodevalancheStudioRailSection | null>(null)
  const [drag, setDrag] = useState<{ id: CodevalancheStudioRailSection; to: number } | null>(null)
  const [said, say] = useState("")
  const name = (id: CodevalancheStudioRailSection) => destinations[id][0] ? t(destinations[id][0]) : ARCADE_NAME

  function move(id: CodevalancheStudioRailSection, to: number) {
    if (to < 0 || to >= order.length || order[to] === id) return false
    const next = order.filter(section => section !== id)
    next.splice(to, 0, id)
    writeCodevalancheStudioRailOrder(next)
    say(t("studio.boards.sectionMoved", { name: name(id), position: to + 1, count: next.length }))
    return true
  }
  // A moved button leaves the page for a moment, and the keyboard with it.
  useLayoutEffect(() => {
    const id = refocus.current
    refocus.current = null
    if (id) root.current?.querySelector<HTMLButtonElement>(`[data-section="${id}"]`)?.focus()
  }, [order])

  function finish(commit: boolean) {
    if (press.current?.started) swallowClick.current = true
    press.current = null
    setDrag(null)
    if (commit && drag) move(drag.id, drag.to)
  }
  const dragging = drag !== null
  useEffect(() => {
    if (!dragging) return
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      event.stopPropagation()
      swallowClick.current = true
      press.current = null
      setDrag(null)
    }
    window.addEventListener("keydown", escape, true)
    return () => window.removeEventListener("keydown", escape, true)
  }, [dragging])

  function pointerDown(event: PointerEvent<HTMLButtonElement>, id: CodevalancheStudioRailSection) {
    swallowClick.current = false
    if (event.button !== 0 || event.isPrimary === false || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const buttons = [...root.current!.querySelectorAll<HTMLElement>("[data-section]")]
    press.current = { id, pointer: event.pointerId, y: event.clientY, tops: buttons.map(button => button.getBoundingClientRect().top),
      zoom: buttons[0].getBoundingClientRect().height / buttons[0].offsetHeight || 1, started: false }
  }
  function pointerMove(event: PointerEvent<HTMLButtonElement>) {
    const held = press.current
    if (!held || held.pointer !== event.pointerId) return
    // Let go where nothing told this button: the section goes back down.
    if (!event.buttons) { finish(false); return }
    const moved = event.clientY - held.y
    if (!held.started) {
      if (Math.abs(moved) < 5) return
      held.started = true
      event.currentTarget.setPointerCapture(event.pointerId)
    }
    const from = order.indexOf(held.id), step = held.tops[1] - held.tops[0]
    const y = Math.max(held.tops[0] - held.tops[from] - 6, Math.min(held.tops[held.tops.length - 1] - held.tops[from] + 6, moved))
    const to = Math.max(0, Math.min(order.length - 1, from + Math.round(y / step)))
    // The pointer moves the button; only a new place draws the bar again.
    root.current!.style.setProperty("--cv-rail-drag", `${y / held.zoom}px`)
    if (drag?.id !== held.id || drag.to !== to) setDrag({ id: held.id, to })
  }
  function keyDown(event: KeyboardEvent<HTMLButtonElement>, id: CodevalancheStudioRailSection) {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return
    event.preventDefault()
    event.stopPropagation()
    if (move(id, order.indexOf(id) + (event.key === "ArrowUp" ? -1 : 1))) refocus.current = id
  }

  const from = drag ? order.indexOf(drag.id) : -1
  const shift = (index: number) => !drag || index < 0 ? undefined : from < index && index <= drag.to ? "up" : drag.to <= index && index < from ? "down" : undefined
  const selected = order.findIndex(id => id === board)
  const itemClass = PLATFORM_OVERLAY_COMPACT_ITEM_CLASS
  return <div ref={root} className="cv-studio-navigation-sections" data-dragging={dragging ? "" : undefined}
    onClickCapture={event => {
      // Letting go of a dragged section is not a press on it. A press from the keyboard has no detail and always counts.
      if (!swallowClick.current || event.detail === 0) return
      swallowClick.current = false
      event.preventDefault()
      event.stopPropagation()
    }}>
    <i aria-hidden className="cv-studio-navigation-selected" data-at={selected >= 0 ? selected : undefined}
      data-shift={shift(selected)} data-held={drag && drag.id === board ? "" : undefined} />
    {order.map((id, index) => {
      const Icon = destinations[id][1]
      const count = id === "projects" ? waiting : 0
      const label = labelWithWaiting(name(id), count)
      return <ContextMenu.Root key={id}>
        <ContextMenu.Trigger asChild>
          <Button variant="unstyled" size="unstyled" type="button" className="cv-studio-rail-button" data-testid={`sidebar-board-${id}`} data-section={id}
            data-held={drag?.id === id ? "" : undefined} data-shift={shift(index)}
            aria-label={label} title={drag ? undefined : label} aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown" aria-current={board === id ? "page" : undefined}
            onPointerEnter={() => warmCodevalancheStudioSection(id)} onFocus={() => warmCodevalancheStudioSection(id)}
            onPointerDown={event => pointerDown(event, id)} onPointerMove={pointerMove} onPointerUp={() => finish(true)} onPointerCancel={() => finish(false)}
            onKeyDown={event => keyDown(event, id)} onClick={() => showCodevalancheStudioHomeBoard(id)}>
            <Icon aria-hidden />
            {count > 0 && <span className="cv-studio-navigation-attention" aria-hidden />}
          </Button>
        </ContextMenu.Trigger>
        <ContextMenu.Portal><ContextMenu.Content className={`${PLATFORM_OVERLAY_CONTENT_CLASS} ${PLATFORM_OVERLAY_COMPACT_CONTENT_CLASS}`} aria-label={name(id)}>
          <ContextMenu.Item className={itemClass} data-testid="sidebar-board-up" disabled={index === 0} onSelect={() => move(id, index - 1)}><ArrowUp aria-hidden />{t("studio.mix.layers.up")}</ContextMenu.Item>
          <ContextMenu.Item className={itemClass} data-testid="sidebar-board-down" disabled={index === order.length - 1} onSelect={() => move(id, index + 1)}><ArrowDown aria-hidden />{t("studio.mix.layers.down")}</ContextMenu.Item>
          <ContextMenu.Item className={itemClass} data-testid="sidebar-board-reset" disabled={order.join() === CODEVALANCHE_STUDIO_RAIL_SECTIONS.join()} onSelect={() => {
            writeCodevalancheStudioRailOrder(CODEVALANCHE_STUDIO_RAIL_SECTIONS)
            say(t("studio.boards.resetOrder"))
          }}><RotateCcw aria-hidden />{t("studio.boards.resetOrder")}</ContextMenu.Item>
        </ContextMenu.Content></ContextMenu.Portal>
      </ContextMenu.Root>
    })}
    <span className="sr-only" role="status">{said}</span>
  </div>
}

export function CodevalancheStudioNavigationRail(input: {
  board: CodevalancheStudioHomeBoard | null
  projects: readonly CodevalancheWorkspaceSummary[]
  favorites: readonly CodevalancheWorkspaceSummary[]
  selectedProjectId: string | null
  onOpenProject: (id: string) => void
  footer: ReactNode
}) {
  const { t } = useCodevalancheStudioLocalization()
  const statusOf = useCodevalancheStudioProjectStatuses(input.projects)
  const waiting = countCodevalancheStudioProjectTabsWaiting(input.projects.map(project => statusOf(project.id)))
  const labelWithWaiting = (label: string, count: number) =>
    count ? `${label}: ${t("studio.projectTabs.waiting", { count })}` : label

  return <nav className="cv-studio-navigation-rail"
    data-testid="studio-navigation-rail" aria-label={t("studio.core.codevalancheStudioNavigation")}>
    <div className="cv-studio-navigation-links">
      <RailSections board={input.board} waiting={waiting} labelWithWaiting={labelWithWaiting} />
      <CodevalancheArcadeLauncher />
      {input.favorites.length > 0 && <section className="cv-studio-navigation-favorites"
        data-testid="sidebar-favorites" aria-label={t("studio.boards.filterFavorites")}>
        {input.favorites.map(project => {
          const count = statusOf(project.id).waiting
          const label = labelWithWaiting(project.name, count)
          return <Button variant="unstyled" size="unstyled" type="button" key={project.id}
            className="cv-studio-rail-button" data-testid="studio-navigation-favorite"
            aria-label={label} title={label} aria-current={input.selectedProjectId === project.id ? "page" : undefined}
            onClick={() => input.onOpenProject(project.id)}>
            <CodevalancheStudioProjectIcon workspaceId={project.id} fallbackName={project.name} size={22} />
            {count > 0 && <span className="cv-studio-navigation-attention" aria-hidden />}
          </Button>
        })}
      </section>}
    </div>
    {input.footer}
  </nav>
}
