"use client"

import { useEffect, useId, useMemo, useRef, useState } from "react"
import { ArrowLeftRight, Columns2, Layers, Maximize2, PanelRightOpen } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { studioConversationMediaCopy } from "@/lib/localization/codevalancheStudioConversationMediaCopy"
import { buildProducedChatAttachmentPreviewUrl } from "./codevalancheStudioChatPanelModel"
import { useStudioVisualDock } from "./CodevalancheStudioVisualDock"

export type ParsedCompareSpec = {
  beforeUrl: string
  afterUrl: string
  beforeLabel: string
  afterLabel: string
  title: string
}

/**
 * Parses a fenced ```compare block:
 * ```compare
 * title: Checkout Redesign
 * before: artifacts/checkout-before.png | Before (v1)
 * after: artifacts/checkout-after.png | After (v2)
 * ```
 */
export function parseCompareBlock(language: string | null, raw: string, workspaceId: string | null, defaults: Pick<ParsedCompareSpec, "beforeLabel" | "afterLabel" | "title">): ParsedCompareSpec | null {
  if ((language ?? "").trim().toLowerCase() !== "compare") return null
  let beforeSrc = "", afterSrc = ""
  let { beforeLabel, afterLabel, title } = defaults
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const m = /^(title|before|after|beforelabel|afterlabel|caption)\s*:\s*(.+)$/iu.exec(trimmed)
    if (!m) continue
    const key = m[1]!.toLowerCase(), val = m[2]!.trim()
    if (key === "title") { title = val; continue }
    if (key === "beforelabel") { beforeLabel = val; continue }
    if (key === "afterlabel") { afterLabel = val; continue }
    if (key === "caption") { continue }
    const [srcPart, labelPart] = val.split("|").map((s) => s.trim())
    if (key === "before") { beforeSrc = srcPart ?? ""; if (labelPart) beforeLabel = labelPart }
    if (key === "after") { afterSrc = srcPart ?? ""; if (labelPart) afterLabel = labelPart }
  }
  const resolveUrl = (src: string) => {
    if (!src) return null
    if (/^data:image\/(?:png|jpeg|webp);base64,/iu.test(src) || /^https?:\/\//iu.test(src)) return src
    return workspaceId ? buildProducedChatAttachmentPreviewUrl(workspaceId, src.replace(/^\.?\//u, "")) : null
  }
  const beforeUrl = resolveUrl(beforeSrc)
  const afterUrl = resolveUrl(afterSrc)
  if (!beforeUrl || !afterUrl) return null
  return { beforeUrl, afterUrl, beforeLabel, afterLabel, title }
}

function CompareStage(input: {
  spec: ParsedCompareSpec
  mode: "slider" | "side" | "overlay"
  pos: number
  onPos: (next: number) => void
  labels: ReturnType<typeof studioConversationMediaCopy>
  maxHeightClass?: string
}) {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const dragging = useRef(false)
  const updateFromClientX = (clientX: number) => {
    const rect = stageRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return
    const pct = Math.max(0, Math.min(100, Math.round(((clientX - rect.left) / rect.width) * 100)))
    input.onPos(pct)
  }

  if (input.mode === "side") {
    return (
      <div className="grid grid-cols-2 gap-2 p-3">
        <figure className="flex flex-col gap-1 overflow-hidden rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)]">
          <img src={input.spec.beforeUrl} alt={input.spec.beforeLabel} className={`w-full object-contain ${input.maxHeightClass ?? "max-h-[340px]"}`} />
          <figcaption className="border-t border-[var(--cv-border-subtle)] px-2 py-1 text-center text-platform-caption text-[var(--cv-fg-secondary)]">{input.spec.beforeLabel}</figcaption>
        </figure>
        <figure className="flex flex-col gap-1 overflow-hidden rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)]">
          <img src={input.spec.afterUrl} alt={input.spec.afterLabel} className={`w-full object-contain ${input.maxHeightClass ?? "max-h-[340px]"}`} />
          <figcaption className="border-t border-[var(--cv-border-subtle)] px-2 py-1 text-center text-platform-caption text-[var(--cv-fg-secondary)]">{input.spec.afterLabel}</figcaption>
        </figure>
      </div>
    )
  }

  if (input.mode === "overlay") {
    return (
      <div className="flex flex-col gap-2 p-3">
        <div className="relative overflow-hidden rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)]">
          <img src={input.spec.beforeUrl} alt={input.spec.beforeLabel} className={`block w-full object-contain ${input.maxHeightClass ?? "max-h-[360px]"}`} />
          <img
            src={input.spec.afterUrl}
            alt={input.spec.afterLabel}
            style={{ opacity: input.pos / 100 }}
            className="pointer-events-none absolute inset-0 h-full w-full object-contain"
          />
          <span className="absolute start-2 top-2 rounded-[var(--cv-radius-control)] bg-[var(--cv-surface)] px-2 py-1 text-platform-caption font-medium text-[var(--cv-fg)]">
            {input.labels.overlay} · {input.pos}% {input.spec.afterLabel}
          </span>
        </div>
        <label className="flex items-center gap-2 text-platform-caption text-[var(--cv-fg-muted)]">
          <span>{input.spec.beforeLabel}</span>
          <Input type="range" aria-label={input.labels.overlay} min={0} max={100} value={input.pos} onChange={event => input.onPos(Number(event.target.value))} className="min-w-0 flex-1 accent-[var(--codevalanche-teal)]" />
          <span>{input.spec.afterLabel}</span>
        </label>
      </div>
    )
  }

  return (
    <div className="p-3">
      <div
        ref={stageRef}
        data-testid="studio-image-compare-stage"
        role="slider"
        tabIndex={0}
        aria-label={input.labels.slider}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={input.pos}
        onKeyDown={event => {
          const step = event.key === "ArrowLeft" ? -5 : event.key === "ArrowRight" ? 5 : 0
          if (step === 0 && event.key !== "Home" && event.key !== "End") return
          event.preventDefault()
          input.onPos(event.key === "Home" ? 0 : event.key === "End" ? 100 : Math.max(0, Math.min(100, input.pos + step)))
        }}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          dragging.current = true
          updateFromClientX(e.clientX)
        }}
        onPointerMove={(e) => { if (dragging.current) updateFromClientX(e.clientX) }}
        onLostPointerCapture={() => { dragging.current = false }}
        className="relative cursor-ew-resize overflow-hidden rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)] select-none"
      >
        <img src={input.spec.afterUrl} alt={input.spec.afterLabel} draggable={false} className={`block w-full object-contain ${input.maxHeightClass ?? "max-h-[380px]"}`} />
        <div
          style={{ clipPath: `inset(0 ${100 - input.pos}% 0 0)` }}
          className="pointer-events-none absolute inset-0"
        >
          <img src={input.spec.beforeUrl} alt={input.spec.beforeLabel} draggable={false} className="h-full w-full object-contain" />
        </div>
        <div style={{ left: `${input.pos}%` }} className="pointer-events-none absolute inset-y-0 w-px bg-[var(--cv-fg)]">
          <span className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 inline-flex size-8 items-center justify-center rounded-full border border-[var(--cv-border-strong)] bg-[var(--cv-surface)] text-[var(--cv-fg)] shadow-[var(--cv-elevation-raised)]">
            <ArrowLeftRight size="sm" />
          </span>
        </div>
        {/* The divider and image clip use physical coordinates even in RTL. */}
        {input.pos > 0 ? (
          <span
            style={{ maxWidth: `calc(${input.pos}% - 1rem)` }}
            className="pointer-events-none absolute left-2 top-2 truncate rounded-[var(--cv-radius-control)] bg-[var(--cv-surface)] px-2 py-1 text-platform-caption font-medium text-[var(--cv-fg)]"
          >
            {input.spec.beforeLabel}
          </span>
        ) : null}
        {input.pos < 100 ? (
          <span
            style={{ maxWidth: `calc(${100 - input.pos}% - 1rem)` }}
            className="pointer-events-none absolute right-2 top-2 truncate rounded-[var(--cv-radius-control)] bg-[var(--cv-accent)] px-2 py-1 text-platform-caption font-medium text-[var(--cv-accent-contrast)]"
          >
            {input.spec.afterLabel}
          </span>
        ) : null}
      </div>
    </div>
  )
}

export function CodevalancheStudioImageCompare({ spec, docked = false }: { spec: ParsedCompareSpec; docked?: boolean }) {
  const { translator, t } = useCodevalancheStudioLocalization()
  const labels = studioConversationMediaCopy(translator.locale)
  const [mode, setMode] = useState<"slider" | "side" | "overlay">("slider")
  const [pos, setPos] = useState(50)
  const id = useId()
  const dock = useStudioVisualDock()
  const register = dock?.register
  const dockItem = useMemo(() => ({
    id, title: spec.title, render: () => <CodevalancheStudioImageCompare spec={spec} docked />,
  }), [id, spec])
  useEffect(() => docked ? undefined : register?.(dockItem), [dockItem, docked, register])

  return (
    <Dialog>
    <div
      data-testid="studio-image-compare"
      className="cv-response-block my-3 overflow-hidden rounded-[var(--cv-chat-radius)] border border-[var(--cv-border-subtle)] bg-[var(--cv-chat-surface)]"
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--cv-border-subtle)] px-3 py-2 text-platform-caption">
        <Columns2 size="sm" className="text-[var(--cv-accent)]" aria-hidden />
        <span className="font-medium text-[var(--cv-fg)]">{spec.title}</span>
        <div className="ms-auto flex items-center gap-1">
          <Button type="button" variant={mode === "slider" ? "default" : "ghost"} size="xs" onClick={() => setMode("slider")}>
            <ArrowLeftRight size="sm" aria-hidden />{labels.slider}
          </Button>
          <Button type="button" variant={mode === "side" ? "default" : "ghost"} size="xs" onClick={() => setMode("side")}>
            <Columns2 size="sm" aria-hidden />{labels.sideBySide}
          </Button>
          <Button type="button" variant={mode === "overlay" ? "default" : "ghost"} size="xs" onClick={() => setMode("overlay")}>
            <Layers size="sm" aria-hidden />{labels.overlay}
          </Button>
          {dock && !docked && <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="studio-image-compare-dock"
            aria-label={labels.dock}
            onClick={() => dock.open(dockItem)}
          >
            <PanelRightOpen size="sm" aria-hidden />
          </Button>}
          <DialogTrigger asChild>
            <Button type="button" variant="ghost" size="icon-xs" aria-label={t("studio.message.player.fullscreen")}>
              <Maximize2 size="sm" aria-hidden />
            </Button>
          </DialogTrigger>
        </div>
      </div>
      <CompareStage spec={spec} mode={mode} pos={pos} onPos={setPos} labels={labels} />
    </div>
          <DialogContent className="flex max-h-[90vh] w-[92vw] max-w-[1240px] flex-col gap-2 p-3 sm:max-w-[1240px]">
            <DialogTitle className="pe-8 text-platform-label font-medium text-[var(--cv-fg)]">
              {spec.title}
            </DialogTitle>
            <CompareStage spec={spec} mode={mode} pos={pos} onPos={setPos} labels={labels} maxHeightClass="max-h-[72vh]" />
          </DialogContent>
    </Dialog>
  )
}
