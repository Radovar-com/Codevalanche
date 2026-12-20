"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { renderStudioMermaid, studioMermaidPng } from "./codevalancheStudioMermaidRender"

export function CodevalancheStudioAssistantMermaid(input: { code: string; theme: "light" | "dark"; children: ReactNode }) {
  const { t } = useCodevalancheStudioLocalization()
  const host = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(false)
  const [result, setResult] = useState<{ code: string; theme: string; src: string | null } | null>(null)
  const [view, setView] = useState<"diagram" | "code">("diagram")
  const [copy, setCopy] = useState<"idle" | "busy" | "done" | "failed">("idle")
  const current = result?.code === input.code && result.theme === input.theme ? result : null
  const src = current?.src
  useEffect(() => {
    if (!host.current) return
    if (typeof IntersectionObserver === "undefined") { setNear(true); return }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setNear(true); observer.disconnect() }
    }, { rootMargin: "300px" })
    observer.observe(host.current)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (!near) return
    let active = true
    setCopy("idle")
    void renderStudioMermaid(input.code, input.theme).then(
      url => { if (active) setResult({code: input.code, theme: input.theme, src: url}) },
      () => { if (active) setResult({code: input.code, theme: input.theme, src: null}) },
    )
    return () => { active = false }
  }, [near, input.code, input.theme])
  const canCopy = Boolean(src) && typeof navigator !== "undefined" && Boolean(navigator.clipboard?.write) && typeof ClipboardItem !== "undefined" && typeof ClipboardItem.supports === "function" && ClipboardItem.supports("image/png")
  function copyImage() {
    if (!src || !canCopy) return
    setCopy("busy")
    // Start the clipboard operation in the click gesture; image encoding may be async.
    const png = studioMermaidPng(src)
    void navigator.clipboard.write([new ClipboardItem({"image/png": png})]).then(() => setCopy("done"), () => setCopy("failed"))
  }
  return <div ref={host} className="cv-response-block cv-agent-visual" data-testid="studio-mermaid" dir="auto">
    <div className="cv-agent-visual-header">
      <span className="cv-agent-visual-label">Mermaid</span>
      <div className="flex items-center gap-2">
        {src ? <Button variant="ghost" size="sm" onClick={() => setView(view === "diagram" ? "code" : "diagram")}>{t(view === "diagram" ? "studio.message.diagramViewCode" : "studio.message.diagramView")}</Button> : null}
        {canCopy && copy !== "busy" ? <Button variant="ghost" size="sm" onClick={copyImage}>{t("studio.message.diagramCopyImage")}</Button> : null}
      </div>
    </div>
    <div aria-live="polite" className="text-platform-caption text-[var(--cv-fg-muted)]">
      {copy === "done" ? t("studio.message.diagramImageCopied") : copy === "failed" ? t("studio.message.diagramCopyFailed") : null}
    </div>
    {current?.src === null ? <p role="note" className="cv-agent-visual-note">{t("studio.message.diagramUnavailable")}</p> : null}
    {src && view === "diagram" ? <img data-testid="studio-mermaid-image" src={src} alt={t("studio.message.diagramFrameTitle")} decoding="async" className="mx-auto block max-h-[600px] max-w-full object-contain p-3" onError={() => setResult({code:input.code,theme:input.theme,src:null})} /> : current || view === "code" ? input.children : <p className="cv-agent-visual-note">{t("studio.message.diagramLoading")}</p>}
  </div>
}
