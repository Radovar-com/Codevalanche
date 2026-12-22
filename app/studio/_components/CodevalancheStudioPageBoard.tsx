"use client"
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react"
import { createPortal } from "react-dom"
import { Button } from "@/components/ui/button"
import { GripVertical, RotateCcw } from "@/components/ui/icons"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { arrangeFrames, frameEdges, type FrameEdge, type Board, type BoardFrame } from "@/lib/desktop/codevalanchePageLayout"
import type { BoardBounds } from "@/lib/desktop/codevalanchePageFrameMessages"
import type { PageFrameControl } from "./CodevalancheStudioPageFrame"
import type { useCodevalanchePageEdits } from "./useCodevalanchePageEdits"

const directions = { nw:"↖", n:"↑", ne:"↗", e:"→", se:"↘", s:"↓", sw:"↙", w:"←" } as const
type Gesture = { id: number; index: number; resize: false | FrameEdge; x: number; y: number; dx: number; dy: number }
type Props = {
  board: Board; edits: ReturnType<typeof useCodevalanchePageEdits>; canvas: HTMLDivElement
  control: PageFrameControl; top: number; exit: () => void
}

export function CodevalancheStudioPageBoard({ board, edits, canvas, control, top, exit }: Props) {
  const [bounds, setBounds] = useState<BoardBounds>()
  const [active, select] = useState(0)
  const [preview, show] = useState<BoardFrame[] | null>(null)
  const drag = useRef<Gesture | null>(null)
  const base = useMemo(() => edits.model!.api.currentFrames(board, edits.changes), [board, edits.changes, edits.model])
  const frames = preview ?? base
  const rest = useRef(() => {})
  rest.current = () => edits.arrange(base, true)
  useEffect(() => {
    control.board(board.selector, setBounds)
    return () => {
      if (drag.current) rest.current()
      drag.current = null
      control.board(null)
    }
  }, [board, control])

  function cancel() {
    if (!drag.current) return
    rest.current()
    drag.current = null
    show(null)
  }
  useEffect(() => {
    const escape = (event: globalThis.KeyboardEvent) => {
      if (!drag.current && (!(event.target instanceof Node) || !canvas.contains(event.target))) return
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z" && !event.altKey) {
        event.preventDefault()
        if (drag.current) cancel()
        else edits.move(!event.shiftKey)
        return
      }
      if (event.key !== "Escape") return
      if (drag.current) cancel()
      else exit()
    }
    window.addEventListener("keydown", escape)
    window.addEventListener("blur", cancel)
    return () => { window.removeEventListener("keydown", escape); window.removeEventListener("blur", cancel) }
  })
  useEffect(() => { cancel() }, [bounds?.rect.width, bounds?.narrow])

  if (!bounds) return <p role="status" className="px-3 pt-2">{t("studio.artifacts.loading")}</p>
  const { rect, narrow } = bounds
  if (narrow || !rect.width) return <p role="status" className="px-3 pt-2">{t("studio.artifacts.narrowLayout")}</p>
  const unit = (rect.width + 12) / 12

  function start(event: PointerEvent, index: number, resize: false | FrameEdge) {
    if (drag.current || event.button !== 0 || !event.isPrimary || edits.saving) return
    event.currentTarget.setPointerCapture(event.pointerId)
    select(index)
    drag.current = { id: event.pointerId, index, resize, x: event.clientX - rect.x, y: event.clientY - rect.y, dx: 0, dy: 0 }
  }
  function update(event: PointerEvent, finish: boolean) {
    const state = drag.current
    if (!state || state.id !== event.pointerId) return
    const dx = Math.round((event.clientX - rect.x - state.x) / unit)
    const dy = Math.round((event.clientY - rect.y - state.y) / 40)
    if (!finish && dx === state.dx && dy === state.dy) return
    state.dx = dx
    state.dy = dy
    const next = arrangeFrames(base, state.index, dx, dy, state.resize)
    if (finish) {
      drag.current = null
      show(null)
      edits.arrange(next, next === base)
    } else {
      show(next)
      edits.arrange(next, true)
    }
  }
  function keyboard(event: KeyboardEvent, index: number, resize: false | FrameEdge) {
    const dx = Number(event.key === "ArrowRight") - Number(event.key === "ArrowLeft")
    const dy = Number(event.key === "ArrowDown") - Number(event.key === "ArrowUp")
    if ((!dx && !dy) || drag.current || edits.saving) return
    event.preventDefault()
    const next = arrangeFrames(base, index, dx, dy, resize || event.shiftKey, true)
    if (next === base) return
    edits.arrange(next)
    const frame = next[index]
    const end = rect.y + top + (frame.y + frame.h - 1) * 40
    const start = rect.y + top + (frame.y - 1) * 40
    if (dy > 0 && end > canvas.clientHeight) control.pan(end - canvas.clientHeight)
    if (dy < 0 && start < top) control.pan(start - top)
  }
  const handlers = (index: number, resize: false | FrameEdge) => ({
    onPointerDown: (event: PointerEvent) => start(event, index, resize),
    onPointerMove: (event: PointerEvent) => update(event, false),
    onPointerUp: (event: PointerEvent) => update(event, true),
    onLostPointerCapture: cancel, onPointerCancel: cancel,
    onFocus: () => select(index),
    onKeyDown: (event: KeyboardEvent) => keyboard(event, index, resize),
  })

  return <>
    <div className="flex min-h-9 items-center justify-between gap-2 px-3 pt-1 text-[var(--ui-text-muted)]">
      <span>{t("studio.artifacts.arrangeHint")}<span className="sr-only">{t("studio.artifacts.frameKeyboard")}</span></span>
      {edits.changes.some(c => c.layout) && !edits.saving && <Button size="unstyled" variant="unstyled" className="ui-hover-surface grid size-7 place-items-center rounded-cv-control" data-testid="page-reset-layout"
        title={t("studio.artifacts.resetLayout")} aria-label={t("studio.artifacts.resetLayout")} onClick={() => edits.arrange(board.frames)}><RotateCcw /></Button>}
    </div>
    {createPortal(<div data-testid="page-board" role="group" aria-label={t("studio.artifacts.arrange")}
      onWheel={event => control.pan(event.deltaY * (event.deltaMode === 1 ? 18 : 1))}
      className="pointer-events-none absolute inset-0 z-4 overflow-clip">
      {preview && <div aria-hidden className="cv-page-frame-grid absolute" style={{ left: rect.x, top: top + rect.y - 6, height: rect.height + 12, width: rect.width,
        backgroundSize: unit + "px 40px" }} />}
      {frames.map(({ label, selector, x, y, w, h }, index) => {
        const chosen = index === active
        const caption = label + " · " + w + " × " + h
        return <div key={selector} className={`absolute rounded-cv-panel ${chosen ? "z-10" : ""}`}
          style={{ left: rect.x + (x-1)*unit, top: top + rect.y + (y-1)*40, width: w*unit-12, height: h*40-12 }}>
          <Button size="unstyled" variant="unstyled" aria-label={caption} title={t("studio.artifacts.frameKeyboard")}
            aria-pressed={chosen} data-testid="page-move-frame" {...handlers(index, false)}
            className={`pointer-events-auto absolute inset-0 cursor-grab touch-none rounded-[inherit] border bg-transparent select-none active:cursor-grabbing ui-hover-card [--cv-border-strong:var(--ui-brand-accent)] ${chosen ? "border-[var(--ui-brand-accent)] ring-1 ring-[var(--ui-brand-accent)]" : "border-dashed border-[color-mix(in_srgb,var(--ui-border-strong)_55%,transparent)]"}`}>
            {chosen && <span aria-hidden className="absolute -top-3 left-3 flex h-5 cv-page-frame-title overflow-hidden items-center gap-1 bg-[var(--ui-brand-accent)] px-1.5 font-medium tabular-nums text-[var(--ui-brand-accent-contrast)] shadow-xs">
              <GripVertical className="size-3" /><span className="truncate">{label}</span><span className="opacity-80">{w} × {h}</span>
            </span>}
          </Button>
          {chosen && frameEdges.map(edge => {
            const side = edge.length === 1
            const horizontal = edge === "n" || edge === "s"
            const name = t("studio.artifacts.resizeFrame") + " · " + label + " " + directions[edge]
            return <Button key={edge} size="unstyled" variant="unstyled" data-testid={edge === "se" ? "page-resize-frame" : undefined}
              data-resize-edge={edge} aria-label={name} title={name} {...handlers(index, edge)}
              className="cv-frame-handle cv-page-handle ui-hover-surface [--cv-surface-hover:transparent] [--cv-hover-surface-ink:var(--ui-brand-accent)] pointer-events-auto absolute grid size-6 touch-none place-items-center text-[var(--ui-bg-surface)]">
              <span aria-hidden className={`cv-frame-grip border-2 border-[var(--ui-brand-accent)] bg-current shadow-xs ${!side ? "size-3" : horizontal ? "h-2 w-5" : "h-5 w-2"}`} />
            </Button>
          })}
        </div>
      })}
    </div>, canvas)}
  </>
}
