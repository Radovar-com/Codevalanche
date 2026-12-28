"use client"

import { useLayoutEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Maximize2, Minus, Plus, X } from "@/components/ui/icons"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { CHAT_TITLE_CLASS } from "@/lib/ui/conversation-styles"

const FIT = { zoom: 100, x: 0, y: 0 }
const MIN_ZOOM = 25
const MAX_ZOOM = 400

/** Reuse the sanitized image. Never insert an assistant's SVG in the document. */
export function CodevalancheStudioDiagramViewer({ src, title }: { src: string; title: string }) {
  const { t } = useCodevalancheStudioLocalization()
  const label = t("studio.message.player.fullscreen")
  return <Dialog>
    <DialogTrigger asChild>
      <Button type="button" variant="ghost" size="icon-sm" title={label} aria-label={label}>
        <Maximize2 aria-hidden />
      </Button>
    </DialogTrigger>
    <DialogContent aria-describedby={undefined} showCloseButton={false}
      className="inset-0 flex w-full max-w-full translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none border-0 p-0 sm:max-w-full">
      <Drawing src={src} title={title} />
    </DialogContent>
  </Dialog>
}

function Drawing({ src, title }: { src: string; title: string }) {
  const { t, translator } = useCodevalancheStudioLocalization()
  const [view, setView] = useState(FIT)
  const drag = useRef<{ id: number; left: number; top: number } | null>(null)
  const stage = useRef<HTMLDivElement>(null)
  const layer = useRef<HTMLDivElement>(null)
  const image = useRef<HTMLImageElement>(null)
  useLayoutEffect(() => {
    layer.current?.style.setProperty("transform", `translate(${view.x * 100}%, ${view.y * 100}%) scale(${view.zoom / 100})`)
  }, [view])
  const zoomLabel = new Intl.NumberFormat(translator.formattingLocale, { style: "percent" }).format(view.zoom / 100)

  // Offsets are fractions of the viewport. Keep at least part of the drawing reachable.
  function move(x: number, y: number, zoom = view.zoom) {
    const box = stage.current, img = image.current
    if (!box || !img || !box.clientWidth || !box.clientHeight) return
    const clamp = (value: number, ratio: number) => {
      const limit = Math.max(0.4, ratio * zoom / 200)
      return Math.max(-limit, Math.min(limit, value))
    }
    setView({ zoom, x: clamp(x, img.clientWidth / box.clientWidth), y: clamp(y, img.clientHeight / box.clientHeight) })
  }
  function changeZoom(delta: number) {
    const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, view.zoom + delta))
    move(view.x * zoom / view.zoom, view.y * zoom / view.zoom, zoom)
  }

  return <>
    <div className="flex items-center gap-1 px-3 py-2">
      <DialogTitle className={`min-w-0 flex-1 truncate ${CHAT_TITLE_CLASS}`}><bdi>{title}</bdi></DialogTitle>
      <Button type="button" variant="secondary" size="icon-sm" aria-label={t("studio.artifacts.zoomOut")}
        disabled={view.zoom === MIN_ZOOM} onClick={() => changeZoom(-25)}><Minus aria-hidden /></Button>
      <Button type="button" variant="secondary" size="sm" className="tabular-nums"
        title={t("studio.componentCopy.reset")} aria-label={t("studio.componentCopy.reset")} onClick={() => setView(FIT)}>
        <span aria-live="polite">{zoomLabel}</span>
      </Button>
      <Button type="button" variant="secondary" size="icon-sm" aria-label={t("studio.artifacts.zoomIn")}
        disabled={view.zoom === MAX_ZOOM} onClick={() => changeZoom(25)}><Plus aria-hidden /></Button>
      <DialogClose asChild>
        <Button type="button" variant="ghost" size="icon-sm" aria-label={t("studio.core.close")}><X aria-hidden /></Button>
      </DialogClose>
    </div>
    <div ref={stage} role="group" tabIndex={0} aria-label={title}
      className="relative min-h-0 flex-1 touch-none cursor-grab overflow-hidden select-none focus-visible:outline-1 focus-visible:-outline-offset-2 active:cursor-grabbing"
      onKeyDown={event => {
        if (event.ctrlKey || event.altKey || event.metaKey) return
        const dx = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0
        const dy = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0
        if (!dx && !dy) return
        event.preventDefault()
        move(view.x + dx / 10, view.y + dy / 10)
      }}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return
        const box = event.currentTarget
        box.setPointerCapture(event.pointerId)
        drag.current = { id: event.pointerId, left: event.clientX - view.x * box.clientWidth, top: event.clientY - view.y * box.clientHeight }
      }}
      onPointerMove={event => {
        const start = drag.current
        if (start?.id !== event.pointerId) return
        move((event.clientX - start.left) / event.currentTarget.clientWidth, (event.clientY - start.top) / event.currentTarget.clientHeight)
      }}
      onLostPointerCapture={() => { drag.current = null }}>
      <div ref={layer} className="pointer-events-none absolute inset-0 flex items-center justify-center">
        <img ref={image} alt={title} src={src} draggable={false} className="max-h-full max-w-full object-contain" />
      </div>
    </div>
  </>
}
