"use client"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"

import { useEffect, useRef, useState } from "react"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"

const MAX_BYTES = 10 * 1024 * 1024
const MAX_PIXELS = 4_000_000

/** Only page one, painted pixels; no PDF scripts, forms, links or embedded viewer. */
export function CodevalancheStudioPdfPreview(input: { url: string; name: string }) {
  const { t } = useCodevalancheStudioLocalization()
  const canvas = useRef<HTMLCanvasElement>(null)
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading")
  useEffect(() => {
    const abort = new AbortController()
    let active = true
    let task: import("pdfjs-dist").PDFDocumentLoadingTask | undefined
    let render: import("pdfjs-dist").RenderTask | undefined
    setState("loading")
    async function draw() {
      const [pdfjs, response] = await Promise.all([import("pdfjs-dist"), requestCodevalancheRoute(input.url, { signal: abort.signal })])
      if (!response.ok || Number(response.headers.get("Content-Length")) > MAX_BYTES) throw new CodevalancheStudioError("pdf_limit")
      const reader = response.body?.getReader()
      if (!reader) throw new CodevalancheStudioError("pdf_unavailable")
      const chunks: Uint8Array[] = []
      let length = 0
      try {
        while (true) {
          const {done, value} = await reader.read()
          if (done) break
          length += value.length
          if (length > MAX_BYTES) throw new CodevalancheStudioError("pdf_limit")
          chunks.push(value)
        }
      } finally { await reader.cancel() }
      if (!active || !canvas.current) return
      const bytes = new Uint8Array(length)
      let offset = 0
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
      pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString()
      task = pdfjs.getDocument({data: bytes, canvasMaxAreaInBytes: MAX_PIXELS * 4, stopAtErrors: true,
        wasmUrl: "/vendor/pdfjs/wasm/", cMapUrl: "/vendor/pdfjs/cmaps/", cMapPacked: true,
        standardFontDataUrl: "/vendor/pdfjs/standard_fonts/", disableAutoFetch: true, useSystemFonts: true})
      // Password prompts are not an interactive PDF surface; download remains available.
      task.onPassword = () => { void task?.destroy(); if (active) setState("failed") }
      const pdf = await task.promise
      const page = await pdf.getPage(1)
      if (!active || !canvas.current) return
      const natural = page.getViewport({scale:1})
      if (![natural.width, natural.height].every(n => Number.isFinite(n) && n > 0)) throw new CodevalancheStudioError("pdf_size")
      const scale = Math.min(1.5, 4096/natural.width, 4096/natural.height, Math.sqrt(MAX_PIXELS/(natural.width*natural.height)))
      const viewport = page.getViewport({scale})
      canvas.current.width = Math.max(1, Math.floor(viewport.width))
      canvas.current.height = Math.max(1, Math.floor(viewport.height))
      render = page.render({canvas: canvas.current, viewport, annotationMode: pdfjs.AnnotationMode.DISABLE})
      await render.promise
      if (active) setState("ready")
      await task.destroy()
    }
    void draw().catch(() => { if (active) setState("failed"); void task?.destroy() })
    return () => { active = false; abort.abort(); render?.cancel(); void task?.destroy() }
  }, [input.url])
  return <div onClick={event => event.stopPropagation()} className="max-h-[78vh] max-w-[88vw] overflow-auto">
    {state !== "ready" ? <p role="status" className="text-platform-body">{t(state === "failed" ? "studio.attachment.pdfUnavailable" : "studio.attachment.pdfLoading")}</p> : null}
    <canvas ref={canvas} role="img" aria-label={input.name} data-state={state} hidden={state !== "ready"} className="max-h-[78vh] max-w-full bg-white object-contain" />
  </div>
}
