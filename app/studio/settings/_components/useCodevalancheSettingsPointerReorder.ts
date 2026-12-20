"use client"
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react"

/**
 * REORDER BY POINTER, NOT BY HTML5 DRAG AND DROP (owner, 12 Oct 2026).
 *
 * The desktop shell never delivers in-page HTML5 drag and drop on Windows: the
 * Tauri window keeps its native file-drop handler, and that handler replaces
 * WebView2's own drag and drop, so `dragover`/`drop` never reach the page
 * (the sidebar met the same wall, see REPAIR-SIDEBAR.md). Dragging a favorite
 * did nothing in the app, and the provider list used the same HTML5 path.
 *
 * This is the sidebar's pointer mechanism, shared by every reorderable list in
 * Settings: the grip captures the pointer, a drag starts past a small
 * threshold, the item under the pointer (in the same list only) is the target
 * and the dragged item takes its place. Escape, window blur and a lost capture
 * cancel. The drop calls the list's own move, the same one its keyboard
 * reorder uses, so what is stored, announced or offered for Undo is the
 * list's business and does not change here.
 */
export function useCodevalancheSettingsPointerReorder(input: {
  ids: readonly string[]
  disabled: boolean
  onDrop: (id: string, from: number, to: number) => void
}) {
  const latest = useRef(input)
  latest.current = input
  const gesture = useRef<{ id: string; pointerId: number; x: number; y: number; grip: HTMLElement; scope: Element; started: boolean } | null>(null)
  const [draggedId, setDraggedId] = useState<string | null>(null), [targetId, setTargetId] = useState<string | null>(null)
  function end() {
    const current = gesture.current
    gesture.current = null
    if (current?.grip.hasPointerCapture(current.pointerId)) current.grip.releasePointerCapture(current.pointerId)
    // A finished drag leaves a click behind. On the provider list a click that
    // reached a card's <summary> opened its accordion on every drop, so the one
    // click that ends this gesture is swallowed, and only that one: the
    // listener is gone once this input event has been handled.
    if (current?.started) swallowTrailingClick(current.grip.ownerDocument.defaultView)
    setDraggedId(null)
    setTargetId(null)
  }
  /** The other item under the pointer, in this list only. */
  function targetAt(x: number, y: number): string | null {
    const current = gesture.current
    const item = current?.grip.ownerDocument.elementFromPoint(x, y)?.closest<HTMLElement>("[data-settings-reorder-id]")
    if (!current || !item || item.closest("[data-settings-reorder-scope]") !== current.scope) return null
    const id = item.dataset.settingsReorderId
    return id && id !== current.id && latest.current.ids.includes(id) ? id : null
  }
  useEffect(() => {
    // Capture phase, ahead of the Settings dialog's own Escape: cancelling a drag must not also close Settings.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !gesture.current?.started) return
      event.preventDefault(); event.stopPropagation(); end()
    }
    const blur = () => { if (gesture.current) end() }
    // A removed grip loses capture on the document, outside its React handler.
    const lostCapture = (event: PointerEvent) => { if (gesture.current?.pointerId === event.pointerId) end() }
    window.addEventListener("keydown", escape, true)
    window.addEventListener("blur", blur)
    document.addEventListener("lostpointercapture", lostCapture, true)
    return () => {
      window.removeEventListener("keydown", escape, true); window.removeEventListener("blur", blur)
      document.removeEventListener("lostpointercapture", lostCapture, true); gesture.current = null
    }
  }, [])
  return {
    draggedId,
    targetId,
    scopeProps: { "data-settings-reorder-scope": "" },
    itemProps: (id: string) => ({ "data-settings-reorder-id": id }),
    gripProps: (id: string) => ({
      "data-dragging": draggedId === id ? "" : undefined,
      onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
        if (latest.current.disabled || event.button !== 0 || !event.isPrimary || gesture.current || latest.current.ids.length < 2) return
        const scope = event.currentTarget.closest("[data-settings-reorder-scope]")
        if (!scope) return
        gesture.current = { id, pointerId: event.pointerId, x: event.clientX, y: event.clientY, grip: event.currentTarget, scope, started: false }
        // A small grip: without capture the pointer leaves it on the first move and the drag is lost.
        event.currentTarget.setPointerCapture(event.pointerId)
      },
      onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
        const current = gesture.current
        if (!current || current.pointerId !== event.pointerId) return
        if (!current.started) {
          if (Math.hypot(event.clientX - current.x, event.clientY - current.y) < 4) return
          current.started = true
          setDraggedId(current.id)
        }
        event.preventDefault()
        const next = targetAt(event.clientX, event.clientY)
        setTargetId(previous => previous === next ? previous : next)
      },
      onPointerUp: (event: ReactPointerEvent<HTMLElement>) => {
        const current = gesture.current
        if (!current || current.pointerId !== event.pointerId) return
        const target = current.started ? targetAt(event.clientX, event.clientY) : null
        end()
        if (!target || latest.current.disabled) return
        const ids = latest.current.ids
        const from = ids.indexOf(current.id), to = ids.indexOf(target)
        if (from < 0 || to < 0) return
        latest.current.onDrop(current.id, from, to)
      },
      onPointerCancel: end,
      onLostPointerCapture: () => { if (gesture.current) end() },
    }),
  }
}

/** The click dispatched with the pointer-up that ended a drag; nothing after it. */
function swallowTrailingClick(view: Window | null) {
  if (!view) return
  const swallow = (event: MouseEvent) => { event.preventDefault(); event.stopPropagation() }
  view.addEventListener("click", swallow, { capture: true, once: true })
  view.setTimeout(() => view.removeEventListener("click", swallow, { capture: true }), 0)
}
