"use client"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { AnchoredPopover } from "@/components/ui/anchored-popover"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import type { PageThread } from "@/lib/desktop/codevalanchePageThreads"
import type { PageFrameRect } from "@/lib/desktop/codevalanchePageFrameMessages"
import { markedRegion } from "./CodevalancheStudioPageRegion"

export type PageMark = { id: string; rect: PageFrameRect }
type Props = {
  threads: PageThread[]; marks: PageMark[]; selected: string | null; frameTop: number
  choose: (id: string | null) => void; children: ReactNode; showAreas: boolean
  /** False when the margin shows the chosen thread instead of a popover. */
  popover?: boolean
}

export function CodevalancheStudioPagePins({ threads, marks, selected, frameTop, choose, children, showAreas, popover = true }: Props) {
  const [hover, setHover] = useState<string | null>(null)
  const pressed = useRef<string | null>(null)
  const bounds = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    if (!bounds.current) return
    const resize = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    resize.observe(bounds.current)
    return () => resize.disconnect()
  }, [])
  const pins = useMemo(() => layoutPins(threads, marks, selected, frameTop, width), [threads, marks, selected, frameTop, width])
  const focus = pins.find(pin => pin.thread.id === selected)
  return <>
    <div ref={bounds} aria-hidden className="pointer-events-none absolute inset-0" />
    {pins.map(({ thread, area, left, top, index }) => {
      const active = selected === thread.id || hover === thread.id
      const label = index + " · " + (thread.comments[0]?.text ?? "").slice(0,150)
      return <div key={thread.id} className="contents">
        {area && (active || showAreas) && <span aria-hidden data-testid="page-mark-area" className="pointer-events-none absolute rounded-cv-control border border-[var(--ui-brand-accent)] bg-[color-mix(in_srgb,var(--ui-brand-accent)_8%,transparent)]"
          style={{ ...area, top: frameTop + area.top, opacity: active ? 1 : .65 }} />}
        <Button type="button" size="unstyled" variant="unstyled" data-testid="page-comment-mark" title={label}
          aria-label={label} aria-expanded={thread.id === selected} aria-haspopup="dialog"
          onPointerEnter={() => setHover(thread.id)} onPointerLeave={() => setHover(null)}
          onFocus={() => setHover(thread.id)} onBlur={() => setHover(null)}
          onPointerDownCapture={() => { pressed.current = selected }}
          onClick={event => {
            const previous = event.detail ? pressed.current : selected
            choose(thread.id === previous ? null : thread.id)
            pressed.current = null
          }}
          className={`absolute grid size-6 place-items-center rounded-full cv-page-pin border-2 border-[var(--ui-bg-surface)] bg-[var(--ui-brand-accent)] font-semibold tabular-nums text-[var(--ui-brand-accent-contrast)] shadow-xs motion-safe:transition-transform ${active ? "z-3 scale-110" : "z-2"}`}
          style={{ left, top }}>
          {index}
        </Button>
      </div>
    })}
    {selected && popover && <AnchoredPopover open openOnHover={false} side="bottom" align="center" label={t("studio.artifacts.comments")}
      className="cv-page-thread-popover p-0" onOpenChange={open => { if (!open) choose(null) }}
      content={children}>
      <span aria-hidden className="pointer-events-none absolute size-0"
        style={focus ? {
          left: focus.left + 12, top: "clamp(12px, " + focus.top + "px, 100% - 30px)",
          height: focus.area ? Math.max(24, frameTop + focus.area.top + focus.area.height - focus.top) : 24,
        } : { left: "50%", top: "40%" }} />
    </AnchoredPopover>}
  </>
}

function layoutPins(threads: PageThread[], marks: PageMark[], selected: string | null, frameTop: number, width: number) {
  const mapped = new Map(marks.map(mark => [mark.id, mark.rect]))
  // A row of 25px can only collide with its immediate neighbours.
  const rows = new Map<number, { left: number; top: number }[]>()
  function overlaps(left: number, top: number) {
    const row = Math.floor(top / 25)
    for (let i = row - 1; i <= row + 1; i++) {
      if (rows.get(i)?.some(pin => Math.abs(pin.left - left) < 25 && Math.abs(pin.top - top) < 25)) return true
    }
    return false
  }
  return threads.flatMap((thread, index) => {
    if (thread.status !== "open" && thread.id !== selected) return []
    const rect = mapped.get(thread.id)
    if (!rect || (!rect.width && !rect.height)) return []
    const excerpt = thread.anchor.htmlExcerpt
    const area = markedRegion(excerpt, rect)
    const point = /^<!--cv-pin (\d{1,5}) (\d{1,5})-->/u.exec(excerpt)
    const x = area ? area.left + area.width : point ? rect.x + rect.width * Math.min(1, Number(point[1])/10000) : rect.x + Math.min(rect.width, 22)
    const y = area ? area.top : point ? rect.y + rect.height * Math.min(1, Number(point[2])/10000) : rect.y
    // The click may have been attached to a whole chart through its stable
    // anchor. Keep the 24px pin and its hover ring outside the heading.
    const heading = !area && (rect.height <= 56 || y - rect.y <= 48)
    const tip = heading && rect.y >= 0 ? rect.y : y
    const start = Math.max(2, Math.min(Math.round(x) - 3, (width || Infinity) - 26))
    let left = start
    let top = frameTop + Math.round(tip) - 28
    if (tip >= 0 && top < frameTop) {
      // No room above the target. For a taller block stay near the hit
      // rather than moving the pin to the bottom of the whole chart.
      const below = area ? area.top + area.height : rect.height <= 56 ? rect.y + rect.height : Math.max(y + 16, rect.y + 44)
      top = frameTop + Math.ceil(below) + 4
    }
    // Keep repeated picks separately clickable at either edge.
    const step = start > width / 2 ? -27 : 27
    while (overlaps(left, top)) {
      left += step
      if (left < 2 || left > width - 26 || Math.abs(left - start) > 81) { left = start; top += 27 }
    }
    const row = Math.floor(top / 25)
    if (!rows.has(row)) rows.set(row, [])
    rows.get(row)!.push({ left, top })
    return [{ thread, area, left, top, index: index + 1 }]
  })
}
