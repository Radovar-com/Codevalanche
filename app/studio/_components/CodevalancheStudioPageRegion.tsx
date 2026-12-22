"use client"
import { useState, type PointerEvent } from "react"
import type { PageFrameRect } from "@/lib/desktop/codevalanchePageFrameMessages"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"

// The frame carries geometry inside the existing untrusted HTML excerpt.
// Only use bounded numbers for painting, never markup or arbitrary CSS.
export function markedRegion(excerpt: string, anchor: PageFrameRect) {
  const match = /^<!--cv-region (\d+) (\d+) (\d+) (\d+) (\d+) (\d+) (-?\d+) (-?\d+)-->/u.exec(excerpt)
  if (!match) return null
  const [, , width, height, , , dx, dy] = match.slice(1).map(Number)
  if ([width,height,dx,dy].some(n => Math.abs(n) > 32000) || width < 5 || height < 5) return null
  // Earlier snapshots contain only pixel offsets. New ones also record the original anchor size.
  const size = /^<!--cv-size (\d{1,5}) (\d{1,5})-->/u.exec(excerpt.slice(match[0].length))
  const sx = size && Number(size[1]) ? anchor.width / Number(size[1]) : 1
  const sy = size && Number(size[2]) ? anchor.height / Number(size[2]) : 1
  return { left: anchor.x + dx * sx, top: anchor.y + dy * sy, width: width * sx, height: height * sy }
}

export function CodevalancheStudioPageRegion({ onPick, cancel, top }: { onPick: (rect: PageFrameRect) => void; cancel: () => void; top: number }) {
  const [start, setStart] = useState<{ x: number; y: number; id: number } | null>(null)
  const [box, setBox] = useState<PageFrameRect | null>(null)
  function point(event: PointerEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.getBoundingClientRect()
    return { x: Math.round(Math.max(0, Math.min(bounds.width, event.clientX - bounds.left))),
      y: Math.round(Math.max(0, Math.min(bounds.height, event.clientY - bounds.top))) }
  }
  function rectangle(event: PointerEvent<HTMLDivElement>) {
    if (!start || event.pointerId !== start.id) return null
    const end = point(event)
    return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y) }
  }
  return <div data-testid="page-region-layer" role="group" aria-label={t("studio.artifacts.regionHint")} tabIndex={0}
    className="absolute inset-x-0 bottom-0 z-10 cursor-crosshair touch-none select-none" style={{ top }}
    onKeyDown={event => { if (event.key === "Escape") cancel() }}
    onPointerDown={event => {
      if (!event.isPrimary || event.button !== 0) return
      event.currentTarget.focus({ preventScroll: true })
      event.currentTarget.setPointerCapture(event.pointerId)
      setStart({ ...point(event), id: event.pointerId })
    }}
    onPointerMove={event => { if (start) setBox(rectangle(event)) }}
    onPointerCancel={cancel}
    onPointerUp={event => {
      const area = rectangle(event)
      setStart(null); setBox(null)
      if (area && area.width >= 5 && area.height >= 5) onPick(area)
    }}>
    {box && <div className="absolute rounded-cv-control border-2 border-[var(--ui-brand-accent)] bg-[color-mix(in_srgb,var(--ui-brand-accent)_12%,transparent)]"
      style={{ left: box.x, top: box.y, width: box.width, height: box.height }} />}
  </div>
}
