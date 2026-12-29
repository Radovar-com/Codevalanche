import { Button } from "@/components/ui/button"
import { useLayoutEffect, useMemo, useRef, useState } from "react"
import type { Montage } from "../../../../lib/desktop/video/model.ts"
import type { Segment } from "../../../../lib/desktop/video/timeline.ts"
import { originalAt, originalCuts, type OriginalCut } from "./media/originals.ts"
import { shiftedSegment } from "./slip.ts"
import { clock } from "./player.ts"
import { Glyph, type Words } from "./ui.tsx"
import "./originalFiles.css"

type OriginalFilesProps = {
  shift?: (bounds: Segment, frames: number) => void
  file: File; montage: Montage; time: number; seek: (ms: number) => void; disabled: boolean; l: Words
}
const precise = (ms: number) => clock(ms) + String(ms % 100).padStart(2, "0")

function Preview({ cut, pause, l }: { cut: OriginalCut; pause: () => void; l: Words }) {
  const { file, photo, inMs, outMs } = cut
  const [url, setUrl] = useState("")
  useLayoutEffect(() => {
    const src = URL.createObjectURL(file)
    setUrl(src)
    return () => URL.revokeObjectURL(src)
  }, [file])
  if (!url) return null
  return <>
    {photo ? <img src={url} alt={file.name} draggable={false}/> :
      <video src={url} aria-label={file.name} controls playsInline preload="metadata"
        onLoadedMetadata={event => { if (inMs) event.currentTarget.currentTime = inMs / 1000 }}
        onPlay={pause} onKeyDown={event => {
          if (!event.ctrlKey && !event.metaKey && (event.code === "Space" || event.key.toLowerCase() === "s"))
            event.stopPropagation()
        }}/>}
    <div className="mix-original-info">
      <small>{l("mix.workbench.source")} <bdi dir="ltr">{precise(inMs)} – {precise(outMs)}</bdi></small>
      <a href={url} download={file.name} data-testid="mix-original-download"
        title={l("mix.workbench.save") + " · " + file.name} aria-label={l("mix.workbench.save") + " · " + file.name}>
        <Glyph name="save"/>
      </a>
    </div>
  </>
}

export function OriginalFiles({ file, montage, time, seek, disabled, l, shift }: OriginalFilesProps) {
  const [body, setBody] = useState<"closed" | "open">("closed")
  const open = body === "open"
  const list = useRef<HTMLDivElement>(null)
  // Timeline positions are cumulative after cuts and reordering. In/out remain
  // relative to the original, even for several pieces of the same occurrence.
  const uses = useMemo(() => {
    let end = 0
    return originalCuts(file, montage.segments).map(cut => {
      const start = end
      end += cut.endMs - cut.startMs
      return { cut, start, end }
    })
  }, [file, montage.segments])
  const index = uses.findIndex(u => time < u.end)
  const current = index < 0 ? uses.length - 1 : index
  const cut = uses[current]?.cut
  useLayoutEffect(() => {
    const box = list.current, item = box?.children[current]
    if (!box || !(item instanceof HTMLElement)) return
    const top = item.offsetTop, bottom = top + item.offsetHeight
    if (top < box.scrollTop) box.scrollTop = top
    else if (bottom > box.scrollTop + box.clientHeight) box.scrollTop = bottom - box.clientHeight
  }, [current, open, disabled])
  if (!cut) return null
  const part = originalAt(file, cut.startMs)
  const bounds = part && { id: cut.segmentId, startMs: part.startMs, endMs: part.endMs }
  const steps = [[-12, "back"], [-1, "prev"], [1, "forward"], [12, "next"]] as const
  return <details className="mix-originals" data-testid="mix-originals" open={open}
    onToggle={event => setBody(event.currentTarget.open ? "open" : "closed")}>
    <summary aria-disabled={disabled && !open} onClick={event => {
      if (disabled && !open) event.preventDefault()
    }}>{l("mix.revision.originals")} <bdi dir="ltr">{current + 1} / {uses.length}</bdi>
      <bdi className="mix-original-name" title={cut.file.name}>{cut.file.name}</bdi>
    </summary>
    {open && !disabled && <div className="mix-original-body">
      {uses.length > 1 && <div ref={list} className="mix-original-uses" aria-label={l("mix.timeline.heading")} role="group">
        {uses.map(({ cut: part, start }, i) =>
          <Button variant="native" size="unstyled" type="button" key={part.id + part.segmentId}
            data-testid={"mix-original-use-" + i} aria-pressed={i === current} onClick={() => seek(start)}>
            <bdi dir="ltr">{clock(start)}</bdi><bdi className="mix-original-name" title={part.file.name}>{part.file.name}</bdi>
          </Button>)}
      </div>}
      <Preview key={cut.id + cut.segmentId + ":" + cut.inMs} cut={cut} l={l} pause={() => seek(time)}/>
      {shift && bounds && !cut.photo && <div>
        <small>{l("mix.layers.offset")} · {l("mix.export.localExport")}</small>
        <div className="mix-slip" dir="ltr">
          {steps.map(([frames, id]) => <Button key={frames} variant="native" size="unstyled"
            data-testid={"mix-slip-" + id} disabled={!shiftedSegment(montage, bounds, frames)}
            onClick={() => shift(bounds, frames)}>{frames > 0 ? "+" : ""}{frames}</Button>)}
        </div>
      </div>}
    </div>}
  </details>
}
