"use client"

import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { CodeXml, PanelRightOpen, Workflow } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"

import { SegmentedControl } from "@/components/ui/segmented-control"
import {
  CODEVALANCHE_LIVE_VISUAL_FRAME_LOADS_PER_DRAWING,
  CODEVALANCHE_LIVE_VISUAL_FRAME_ROUTE,
  CODEVALANCHE_LIVE_VISUAL_FRAME_SANDBOX,
  CODEVALANCHE_LIVE_VISUAL_HEIGHT_BOUNDS,
  buildCodevalancheLiveVisualDocument,
  buildCodevalancheLiveVisualRenderMessage,
  readCodevalancheLiveVisualFailedMessage,
  readCodevalancheLiveVisualHeightMessage,
  type CodevalancheLiveVisualKind,
  type CodevalancheLiveVisualTheme,
} from "@/lib/desktop/codevalancheDesktopLiveVisualFrame"
import { isCodevalancheOwnFrameMessageEvent } from "@/lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"
import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { studioConversationMediaCopy } from "@/lib/localization/codevalancheStudioConversationMediaCopy"
import { useStudioVisualDock } from "./CodevalancheStudioVisualDock"
import { resolveCodevalancheStudioLiveVisualKind } from "./codevalancheStudioAssistantVisualFence"

const CodevalancheStudioAssistantMermaid = lazy(() => import("./CodevalancheStudioAssistantMermaid").then(module => ({ default: module.CodevalancheStudioAssistantMermaid })))

/** A frame that has loaded but reported no height by then is shown as code. */
const LIVE_VISUAL_FIRST_HEIGHT_TIMEOUT_MS = 10_000
const LIVE_VISUAL_INITIAL_HEIGHT_PX = 160

function subscribeToTheme(onChange: () => void): () => void {
  if (typeof MutationObserver !== "function") return () => undefined
  const observer = new MutationObserver(onChange)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] })
  return () => observer.disconnect()
}

/** The app's theme, as `codevalancheAppearanceRuntime` sets it on `<html>`. */
function useDocumentTheme(): CodevalancheLiveVisualTheme {
  return useSyncExternalStore(
    subscribeToTheme,
    () => (document.documentElement.classList.contains("dark") ? "dark" : "light"),
    () => "light",
  )
}

/**
 * A fenced `html`, `svg` or `mermaid` block, drawn ("like Claude"): the
 * visual by default, the code one click away -- the Preview / Code switch is
 * always in the block's header. `children` is the ordinary code block, which
 * is also what a block that is not eligible renders unchanged -- any other
 * language, a fence that has not closed yet (a diagram still streaming is
 * code until its fence closes), an empty one.
 *
 * HTML/SVG isolation lives in `codevalancheDesktopLiveVisualFrame.ts`; Mermaid
 * uses its own inert image renderer. The frame receives a document and two
 * messages it accepts back, from its own window: its height, or that the
 * drawing failed.
 */
export function CodevalancheStudioAssistantLiveVisual(input: {
  className?: string
  code: string
  complete: boolean
  children: ReactNode
}) {
  const theme = useDocumentTheme()
  const kind = resolveCodevalancheStudioLiveVisualKind(input.className)
  if (!kind || !input.complete || !input.code.trim()) return <>{input.children}</>
  if (kind === "mermaid") return <Suspense fallback={input.children}><CodevalancheStudioAssistantMermaid code={input.code} theme={theme}>{input.children}</CodevalancheStudioAssistantMermaid></Suspense>
  return <LiveVisualBlock kind={kind} code={input.code}>{input.children}</LiveVisualBlock>
}

type LiveVisualView = "preview" | "code"

function LiveVisualBlock(input: { kind: CodevalancheLiveVisualKind; code: string; children: ReactNode }) {
  const { translator } = useCodevalancheStudioLocalization()
  const labels = studioConversationMediaCopy(translator.locale)
  const dock = useStudioVisualDock()
  const register = dock?.register
  const dockId = useId()
  const theme = useDocumentTheme()
  // Only a diagram is drawn in the reader's theme; a page or an SVG is drawn as written.
  const documentTheme = input.kind === "mermaid" ? theme : "light"
  const document = useMemo(
    () => buildCodevalancheLiveVisualDocument(input.kind, input.code),
    [input.kind, input.code, documentTheme],
  )
  const [view, setView] = useState<LiveVisualView | "unavailable">("preview")
  const markUnavailable = useCallback(() => setView("unavailable"), [])
  const canDraw = view !== "unavailable"
  const surface = input.kind === "mermaid" ? "theme" : "white"
  const frameTitle = studioT(input.kind === "mermaid" ? "studio.message.diagramFrameTitle" : "studio.message.visualFrameTitle")
  const dockItem = useMemo(() => document && canDraw ? {
    id: dockId,
    title: frameTitle,
    render: () => <DockedLiveVisualFrame document={document} surface={surface} title={frameTitle} />,
  } : null, [dockId, document, canDraw, frameTitle, surface])
  useEffect(() => dockItem ? register?.(dockItem) : undefined, [dockItem, register])
  const drawable = document !== null && canDraw
  const showPreview = drawable && view === "preview"
  const KindIcon = input.kind === "mermaid" ? Workflow : CodeXml
  return (
    <div
      dir="ltr"
      className="cv-response-block cv-agent-visual"
      data-testid="studio-assistant-live-visual"
      data-visual-kind={input.kind}
      data-visual-view={showPreview ? "preview" : "code"}
    >
      <div className="cv-agent-visual-header">
        <span className="cv-agent-visual-label">
          <KindIcon className="cv-agent-code-label-icon" aria-hidden="true" />
          {input.kind}
        </span>
        {drawable ? (
          <SegmentedControl<LiveVisualView>
            value={view}
            onValueChange={setView}
            ariaLabel={studioT("studio.message.visualViewLabel")}
            options={[
              { value: "preview", label: studioT("studio.message.visualPreview"), testId: "studio-assistant-live-visual-preview" },
              { value: "code", label: studioT("studio.message.visualCode"), testId: "studio-assistant-live-visual-code" },
            ]}
          />
        ) : null}
        {dock && dockItem && <Button type="button" variant="ghost" size="icon-xs" aria-label={labels.dock} data-testid="studio-assistant-live-visual-dock" onClick={() => dock.open(dockItem)}>
          <PanelRightOpen size="sm" aria-hidden />
        </Button>}
      </div>
      {showPreview ? (
        <LiveVisualFrame
          key={documentTheme}
          document={document}
          onFailed={markUnavailable}
          surface={surface}
          title={frameTitle}
        />
      ) : (
        <>
          {drawable ? null : (
            <p role="note" className="cv-agent-visual-note" data-testid="studio-assistant-live-visual-fallback">
              {studioT(document === null
                ? "studio.message.visualTooLarge"
                : input.kind === "mermaid" ? "studio.message.diagramUnavailable" : "studio.message.visualUnavailable")}
            </p>
          )}
          {input.children}
        </>
      )}
    </div>
  )
}

function DockedLiveVisualFrame(input: { document: string; surface: "white" | "theme"; title: string }) {
  const [failed, setFailed] = useState(false)
  return failed
    ? <p role="status">{studioT("studio.message.visualUnavailable")}</p>
    : <LiveVisualFrame {...input} onFailed={setFailed} />
}

type LiveVisualDrawing =
  | { phase: "waiting_for_frame" }
  | { phase: "waiting_for_height" }
  | { phase: "drawn"; height: number }

function LiveVisualFrame(input: { document: string; onFailed: (failed: true) => void; surface: "white" | "theme"; title: string }) {
  const { onFailed } = input
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const loadsRef = useRef(0)
  const [drawing, setDrawing] = useState<LiveVisualDrawing>({ phase: "waiting_for_frame" })
  const drawn = drawing.phase === "drawn"
  const height = drawn ? drawing.height : LIVE_VISUAL_INITIAL_HEIGHT_PX

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      // CV-026: this frame (source) at its sandboxed origin, nothing else.
      if (!isCodevalancheOwnFrameMessageEvent(event, frameRef.current?.contentWindow)) return
      if (readCodevalancheLiveVisualFailedMessage(event.data)) {
        onFailed(true)
        return
      }
      const next = readCodevalancheLiveVisualHeightMessage(event.data)
      if (next === null) return
      setDrawing({ phase: "drawn", height: next })
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [onFailed])

  // Counted from the shell's load, not from mount: a lazy frame below the
  // fold has not been asked for yet, and that is not a failure.
  useEffect(() => {
    if (drawing.phase !== "waiting_for_height") return
    const timer = setTimeout(() => onFailed(true), LIVE_VISUAL_FIRST_HEIGHT_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [drawing.phase, onFailed])

  return (
    <iframe
      ref={frameRef}
      src={CODEVALANCHE_LIVE_VISUAL_FRAME_ROUTE}
      sandbox={CODEVALANCHE_LIVE_VISUAL_FRAME_SANDBOX}
      referrerPolicy="no-referrer"
      loading="lazy"
      title={input.title}
      data-testid="studio-assistant-live-visual-frame"
      data-visual-drawn={drawn ? "true" : "false"}
      style={{ height, minHeight: CODEVALANCHE_LIVE_VISUAL_HEIGHT_BOUNDS.min, maxHeight: CODEVALANCHE_LIVE_VISUAL_HEIGHT_BOUNDS.max }}
      className={`block w-full border-0 ${input.surface === "theme" ? "bg-[var(--cv-surface-raised)]" : "bg-white"}`}
      onLoad={() => {
        loadsRef.current += 1
        // The document is handed over exactly once, to the shell. Writing it
        // fires one more load; a load after that means the drawn page
        // navigated its frame somewhere else, which is no longer the figure,
        // so the block falls back to its code.
        if (loadsRef.current > CODEVALANCHE_LIVE_VISUAL_FRAME_LOADS_PER_DRAWING) {
          onFailed(true)
          return
        }
        if (loadsRef.current > 1) return
        setDrawing(current => current.phase === "waiting_for_frame" ? { phase: "waiting_for_height" } : current)
        frameRef.current?.contentWindow?.postMessage(buildCodevalancheLiveVisualRenderMessage(input.document), "*")
      }}
    />
  )
}
