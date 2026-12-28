"use client"
import { useLayoutEffect, useRef, useState, type PointerEvent } from "react"
import { createPortal } from "react-dom"
import { DialogSurface, FullscreenLayer } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Pencil } from "@/components/ui/icons"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioChatPendingAttachment } from "./codevalancheStudioChatPanelShared"
import type { StudioChatAttachmentAddOptions } from "./containers/useStudioChatAttachments"
import { draw, withPhotoNotes, type MediaMark as Mark, type Tool } from "./mediaAnnotation"

type ImageTarget = { attachment: CodevalancheStudioChatPendingAttachment; add(files: File[], options?: StudioChatAttachmentAddOptions): void }
type FrameTarget = {
  source: Blob
  caption: string
  initial: Mark[]
  apply: (blob: Blob, marks: Mark[]) => boolean
}

function point(event: PointerEvent<HTMLCanvasElement>) {
  const canvas = event.currentTarget
  const area = canvas.getBoundingClientRect()
  return {
    x: Math.max(0, Math.min(1, (event.clientX - area.left) / area.width)) * canvas.width,
    y: Math.max(0, Math.min(1, (event.clientY - area.top) / area.height)) * canvas.height,
  }
}

export function MediaDrawingEditor(input: (ImageTarget | FrameTarget) & { close(): void }) {
  const { close } = input
  const url = "source" in input ? input.source : input.attachment.previewUrl
  const caption = "source" in input ? input.caption : input.attachment.fileName
  const canvas = useRef<HTMLCanvasElement>(null)
  const image = useRef<HTMLImageElement | null>(null)
  const origin = useRef<{ id: number; mark: Mark } | null>(null)
  const label = useRef<HTMLInputElement>(null)
  const [tool, setTool] = useState<Tool>("arrow")
  const [marks, setMarks] = useState<Mark[]>(() => "initial" in input ? input.initial : [])
  const [redo, setRedo] = useState<Mark[]>([])
  const initial = useRef(marks)
  const [state, setState] = useState<"opening" | "ready" | "saving" | "failed">("opening")
  const busy = state === "saving"
  useLayoutEffect(() => {
    const source = new Image()
    source.onload = () => {
      const target = canvas.current
      if (!target || !target.getContext("2d")) { setState("failed"); return }
      const scale = Math.min(1, 4096 / Math.max(source.naturalWidth, source.naturalHeight))
      target.width = Math.max(1, Math.round(source.naturalWidth * scale))
      target.height = Math.max(1, Math.round(source.naturalHeight * scale))
      image.current = source
      draw(target.getContext("2d")!, source, initial.current)
      setState("ready")
    }
    source.onerror = () => setState("failed")
    const src = url instanceof Blob ? URL.createObjectURL(url) : url ?? ""
    source.src = src
    return () => {
      source.onload = source.onerror = null
      image.current = null
      if (url instanceof Blob) URL.revokeObjectURL(src)
    }
  }, [url])

  function paint(next: Mark[]) {
    const ctx = canvas.current?.getContext("2d")
    if (ctx && image.current) draw(ctx, image.current, next)
  }
  function finish(event: PointerEvent<HTMLCanvasElement>, commit: boolean) {
    if (origin.current?.id !== event.pointerId) return
    const mark = { ...origin.current.mark, end: point(event) }
    const dx = Math.abs(mark.end.x - mark.start.x), dy = Math.abs(mark.end.y - mark.start.y)
    origin.current = null
    if (!commit || (mark.tool === "box" && Math.min(dx, dy) < 1) || (mark.tool === "arrow" && dx + dy < 2)) {
      paint(marks)
      return
    }
    const next = [...marks, mark]
    paint(next)
    setMarks(next)
    setRedo([])
  }
  function step(next: Mark[], future: Mark[]) {
    if (busy || origin.current) return
    setMarks(next)
    setRedo(future)
    paint(next)
  }
  function save() {
    const target = canvas.current
    if (!target || !image.current || busy || origin.current || !marks.length) return
    setState("saving")
    const current = () => canvas.current === target && target.isConnected
    const complete = (ok: boolean) => { if (current()) { if (ok) close(); else setState("failed") } }
    try {
      const output = "source" in input ? target : withPhotoNotes(target, marks)
      output.toBlob(blob => {
        if (!blob || !current()) { complete(false); return }
        if ("source" in input) {
          try { complete(input.apply(blob, marks)) } catch { complete(false) }
          return
        }
        const { attachment, add } = input
        const { id } = attachment
        if (!id) { complete(false); return }
        const name = attachment.fileName.replace(/\.[^.]*$/u, "").slice(0, 96) + "-annotated.png"
        const file = new File([blob], name, { type: "image/png" })
        add([file], { replaceImage: { localId: attachment.localId, id, current, complete }, onRejected: () => complete(false) })
      }, "image/png")
    } catch { complete(false) }
  }
  return <DialogSurface onClose={close}>
    <FullscreenLayer aria-label={studioT("studio.composer.annotateImage")}
      className="z-[var(--cv-layer-modal)] flex flex-col items-center justify-center-safe gap-3 overflow-auto bg-[var(--cv-surface)] p-4 text-[var(--cv-fg)]">
      <bdi className="max-w-full shrink-0 truncate text-platform-caption text-[var(--cv-fg-muted)]">{caption}</bdi>
      <div className="flex shrink-0 flex-wrap items-center justify-center gap-2">
        {(["point", "box", "arrow", "text"] as const).map(item =>
          <Button type="button" key={item} size="sm" variant={tool === item ? "default" : "outline"} data-testid={"image-" + item}
            disabled={busy} aria-pressed={tool === item} onClick={() => setTool(item)}>
            {studioT(item === "point" ? "studio.artifacts.point" : item === "arrow" ? "studio.composer.annotationArrow" : item === "box" ? "studio.composer.annotationBox" : "studio.previewAnnotation.popover.text")}
          </Button>)}
        {marks.length && !busy ? <Button type="button" size="sm" variant="ghost" data-testid="image-undo"
          onClick={() => step(marks.slice(0, -1), [...redo, marks[marks.length - 1]])}>{studioT("studio.decisions.undo")}</Button> : null}
        {redo.length && !busy ? <Button type="button" size="sm" variant="ghost" data-testid="image-redo"
          onClick={() => step([...marks, redo[redo.length - 1]], redo.slice(0, -1))}>{studioT("studio.turnJournal.redo")}</Button> : null}
      </div>
      {tool === "text" ? <Input ref={label} data-testid="image-label" dir="auto" maxLength={120} className="max-w-sm" aria-label={studioT("studio.previewAnnotation.popover.text")}
        placeholder={studioT("studio.previewAnnotation.note.placeholder")} onKeyDown={event => { if (event.key === "Enter") event.preventDefault() }} /> : null}
      <canvas ref={canvas} data-testid="image-drawing" aria-label={caption}
        className="max-h-[var(--cv-size-chat-attachment-preview-dialog-max-h-compact)] max-w-full shrink-0 cursor-crosshair touch-none rounded-[var(--cv-radius-control)] shadow-lg"
        onPointerDown={event => {
          if (!image.current || busy || origin.current || event.button !== 0) return
          const text = label.current?.value.trim() ?? ""
          if (tool === "text" && !text) { label.current?.focus(); return }
          const start = point(event)
          event.currentTarget.setPointerCapture(event.pointerId)
          origin.current = { id: event.pointerId, mark: { tool, start, end: start, text } }
        }}
        onPointerMove={event => {
          if (origin.current?.id === event.pointerId) paint([...marks, { ...origin.current.mark, end: point(event) }])
        }}
        onPointerUp={event => finish(event, true)}
        onLostPointerCapture={event => finish(event, false)}
        onPointerCancel={event => finish(event, false)} />
      {marks.filter(mark => mark.tool === "point").map((mark, i) =>
        <label key={i} className="flex w-full max-w-sm shrink-0 items-center gap-2 text-platform-body font-semibold">
          {i + 1}
          <Input dir="auto" data-testid="image-point-note" disabled={busy} maxLength={240} value={mark.text}
            placeholder={studioT("studio.previewAnnotation.note.placeholder")}
            onChange={event => setMarks(marks.map(item => item === mark ? { ...mark, text: event.target.value } : item))}
            onKeyDown={event => { if (event.key === "Enter") event.preventDefault() }} />
        </label>)}
      {state === "failed" ? <span role="alert">{studioT("studio.composer.annotationFailed")}</span> : null}
      <div className="flex shrink-0 flex-wrap justify-center gap-2">
        <Button type="button" variant="ghost" onClick={close}>{studioT("studio.core.cancel")}</Button>
        {busy ? <span role="status">{studioT("studio.core.loading")}</span> : marks.length ?
          <Button type="button" data-testid="image-apply" onClick={save}>{studioT("source" in input ? "studio.composer.annotationFrame" : "studio.composer.annotationApply")}</Button> : null}
      </div>
    </FullscreenLayer>
  </DialogSurface>
}

export function ComposerImageDrawing(input: ImageTarget) {
  const [sourceUrl, setSourceUrl] = useState<string | null>(null)
  const label = studioT("studio.composer.annotateImage")
  return <>
    <Button type="button" size="unstyled" variant="unstyled" aria-label={label} title={label} data-testid="image-annotate"
      className="absolute start-1 top-1 inline-flex size-[var(--cv-icon-lg)] items-center justify-center rounded-full border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] text-[var(--cv-fg)]"
      onClick={() => setSourceUrl(input.attachment.previewUrl)}><Pencil aria-hidden className="size-[var(--cv-icon)]" /></Button>
    {sourceUrl && sourceUrl === input.attachment.previewUrl ?
      createPortal(<MediaDrawingEditor {...input} close={() => setSourceUrl(null)} />, document.body) : null}
  </>
}
