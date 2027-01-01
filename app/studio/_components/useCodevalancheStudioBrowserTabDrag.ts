"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react"

/** A shorter move is still a press on the tab. */
const START_PX = 5
/** This close to an end of the row, a held tab makes the row walk. */
const EDGE_PX = 28
const WALK_PX_PER_FRAME = 9
const SETTLE = { duration: 160, easing: "cubic-bezier(0.2, 0.7, 0.3, 1)" }

/** Along the reading direction, from the row's first pixel, in the row's own pixels. */
type BrowserTabPlace = { readonly id: string; readonly start: number; readonly size: number }
type BrowserTabPress = {
  readonly id: string; readonly pointer: number; readonly tab: HTMLElement; readonly face: Element; readonly x: number; readonly scroll: number
  readonly slots: readonly BrowserTabPlace[]; readonly from: number; readonly zoom: number; readonly direction: 1 | -1
  at: number; started: boolean; frame: number
}

/** The place a tab takes once it is held `moved` from its own: a neighbour gives way when half of it is covered. */
function placeOfHeldTab(slots: readonly BrowserTabPlace[], from: number, moved: number): number {
  const held = slots[from]!, start = held.start + moved, end = start + held.size
  let to = from
  while (to < slots.length - 1 && end > slots[to + 1]!.start + slots[to + 1]!.size / 2) to += 1
  if (to === from) while (to > 0 && start < slots[to - 1]!.start + slots[to - 1]!.size / 2) to -= 1
  return to
}

/**
 * The person's own order of the Browser's tabs: held with the mouse or a pen,
 * the tab follows the pointer along the row and the others make room; Alt and
 * an arrow move the focused one. Escape puts a held tab back.
 *
 * The page under the row is a native window of its own. The pressed tab captures
 * the pointer, so the drag goes on while the pointer is over that page, and
 * only the way along the row counts, so the tab never has to be drawn there.
 */
export function useCodevalancheStudioBrowserTabDrag(input: {
  tabIds: readonly string[]
  /** The tabs that change places among themselves; they stand together in the row. */
  movableIds: readonly string[]
  onMove?: (id: string, targetId: string, position: "before" | "after") => void
  /** After a move: the tab's new place, for whoever cannot see it. */
  onMoved: (id: string, place: number) => void
}) {
  const row = useRef<HTMLDivElement>(null)
  const press = useRef<BrowserTabPress | null>(null)
  const swallowClick = useRef(false)
  const settle = useRef<{ id: string; left: number } | null>(null)
  const refocus = useRef<string | null>(null)
  const [drag, setDrag] = useState<{ id: string; from: number; to: number } | null>(null)
  const latest = useRef(input)
  latest.current = input
  const order = input.tabIds.join("\n")

  const tabOf = (id: string) => [...row.current?.children ?? []].find(tab => (tab as HTMLElement).dataset.tabId === id) as HTMLElement | undefined

  function move(id: string, from: number, to: number) {
    const { movableIds, onMove, onMoved } = latest.current
    const target = movableIds[to]
    if (!onMove || !target || from === to || movableIds[from] !== id) return false
    onMove(id, target, to < from ? "before" : "after")
    onMoved(id, movableIds.length === latest.current.tabIds.length ? to : latest.current.tabIds.indexOf(target))
    return true
  }

  const finish = useCallback((commit: boolean) => {
    const held = press.current
    press.current = null
    if (!held) return
    cancelAnimationFrame(held.frame)
    if (!held.started) return
    swallowClick.current = true
    settle.current = { id: held.id, left: held.tab.getBoundingClientRect().left }
    const to = commit ? placeOfHeldTab(held.slots, held.from, held.at) : held.from
    if (to !== held.from) move(held.id, held.from, to)
    setDrag(null)
    // Last: letting go of the pointer reports a lost capture, which must find nothing held.
    if (held.face.hasPointerCapture(held.pointer)) held.face.releasePointerCapture(held.pointer)
  }, [])

  // The tab glides from where it was let go to its place.
  useLayoutEffect(() => {
    const landing = settle.current
    settle.current = null
    const tab = landing && tabOf(landing.id)
    if (tab && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const box = tab.getBoundingClientRect(), away = (landing.left - box.left) / (box.width / tab.offsetWidth || 1)
      if (Math.abs(away) > 1) tab.animate([{ transform: `translateX(${away}px)`, zIndex: 1 }, { transform: "none", zIndex: 1 }], SETTLE)
    }
    // A moved tab leaves the page for a moment, and the keyboard with it.
    const focused = refocus.current && tabOf(refocus.current)
    refocus.current = null
    if (focused) {
      focused.querySelector("button")?.focus()
      focused.scrollIntoView({ block: "nearest", inline: "nearest" })
    }
  }, [drag, order])

  // A tab that came or left while one is held: the measured places are gone.
  useEffect(() => () => finish(false), [order, finish])

  const dragging = drag !== null
  useEffect(() => {
    if (!dragging) return
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      event.stopPropagation()
      finish(false)
    }
    window.addEventListener("keydown", escape, true)
    return () => window.removeEventListener("keydown", escape, true)
  }, [dragging, finish])

  /** Puts the held tab under the pointer; only a new place draws the row again. */
  function follow(x: number) {
    const held = press.current, strip = row.current
    if (!held || !strip) return
    const first = held.slots[0]!, last = held.slots[held.slots.length - 1]!, own = held.slots[held.from]!
    const moved = ((x - held.x) / held.zoom + strip.scrollLeft - held.scroll) * held.direction
    held.at = Math.max(first.start - own.start, Math.min(last.start + last.size - own.start - own.size, moved))
    strip.style.setProperty("--cv-tab-held", `${held.at * held.direction}px`)
    const to = placeOfHeldTab(held.slots, held.from, held.at)
    setDrag(current => current?.id === held.id && current.to === to ? current : { id: held.id, from: held.from, to })
  }

  function walk(x: number) {
    const held = press.current, strip = row.current
    if (!held || !strip) return
    cancelAnimationFrame(held.frame)
    const box = strip.getBoundingClientRect()
    const step = x < box.left + EDGE_PX ? -WALK_PX_PER_FRAME : x > box.right - EDGE_PX ? WALK_PX_PER_FRAME : 0
    if (!step) return
    held.frame = requestAnimationFrame(() => {
      const before = strip.scrollLeft
      strip.scrollLeft += step
      if (strip.scrollLeft === before) return
      follow(x)
      walk(x)
    })
  }

  function onPointerDown(event: PointerEvent<HTMLElement>, id: string) {
    swallowClick.current = false
    const { movableIds, onMove } = latest.current, strip = row.current, tab = event.currentTarget
    // A finger walks the row.
    if (!strip || !onMove || event.button !== 0 || !event.isPrimary || event.pointerType === "touch" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const face = (event.target as Element).closest("[data-tab-face]")
    if (movableIds.length < 2 || !movableIds.includes(id) || !face) return
    // At once: a quick pull leaves the row before its first move is told. The face, so that a mere press still ends on it.
    face.setPointerCapture(event.pointerId)
    const direction = getComputedStyle(strip).direction === "rtl" ? -1 : 1
    const zoom = tab.getBoundingClientRect().width / tab.offsetWidth || 1
    const edge = strip.getBoundingClientRect()
    const slots = movableIds.map(id => {
      const box = tabOf(id)!.getBoundingClientRect()
      return { id, start: (direction === 1 ? box.left - edge.left : edge.right - box.right) / zoom, size: box.width / zoom }
    })
    press.current = { id, pointer: event.pointerId, tab, face, x: event.clientX, scroll: strip.scrollLeft, slots, from: movableIds.indexOf(id), zoom, direction, at: 0, started: false, frame: 0 }
  }

  function onPointerMove(event: PointerEvent<HTMLElement>) {
    const held = press.current
    if (!held || held.pointer !== event.pointerId) return
    // Let go where nothing told this tab: it goes back.
    if (!event.buttons) { finish(false); return }
    if (!held.started) {
      if (Math.abs(event.clientX - held.x) < START_PX) return
      held.started = true
      const own = held.slots[held.from]!
      const gap = Number.parseFloat(getComputedStyle(row.current!).columnGap) || 0
      row.current!.style.setProperty("--cv-tab-room", `${(own.size + gap) * held.direction}px`)
    }
    follow(event.clientX)
    walk(event.clientX)
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>, id: string) {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return
    // Also at the end of the row: the window would answer the key with Back or Forward.
    event.preventDefault()
    event.stopPropagation()
    if (press.current?.started) return
    const forward = (event.key === "ArrowRight") !== (getComputedStyle(row.current!).direction === "rtl")
    const from = latest.current.movableIds.indexOf(id)
    if (from >= 0 && move(id, from, from + (forward ? 1 : -1))) refocus.current = id
  }

  return {
    row: {
      ref: row,
      "data-dragging": dragging ? "" : undefined,
      // Letting go of a held tab is not a press on it. A press from the keyboard has no detail and always counts.
      onClickCapture(event: MouseEvent) {
        if (!swallowClick.current || event.detail === 0) return
        swallowClick.current = false
        event.preventDefault()
        event.stopPropagation()
      },
    },
    tab(id: string) {
      const place = input.movableIds.indexOf(id)
      return {
        "data-tab-id": id,
        "data-held": drag?.id === id ? "" : undefined,
        "data-shift": !drag || place < 0 ? undefined : drag.from < place && place <= drag.to ? "back" : drag.to <= place && place < drag.from ? "on" : undefined,
        onPointerDown: (event: PointerEvent<HTMLElement>) => onPointerDown(event, id),
        onPointerMove,
        onPointerUp: (event: PointerEvent<HTMLElement>) => { if (press.current?.pointer === event.pointerId) finish(true) },
        onPointerCancel: () => finish(false),
        onLostPointerCapture: () => finish(false),
        onKeyDown: (event: KeyboardEvent<HTMLElement>) => onKeyDown(event, id),
      }
    },
    dragging,
  }
}
