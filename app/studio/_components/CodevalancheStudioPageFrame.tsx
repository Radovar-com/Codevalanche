/** Show a project page at panel size, with only the document's own script capability. */
"use client"

import { useEffect, useMemo, useRef, useState, type RefObject } from "react"
import type { PageChange } from "@/lib/desktop/codevalanchePageEdits"
import type { BoardBounds, PageFrameRect } from "@/lib/desktop/codevalanchePageFrameMessages"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import { readPageLink } from "@/lib/codevalanche/workspace/codevalanchePageLink"
import { pageDocumentDefaults } from "@/lib/desktop/codevalanchePageDefaults"
import { codevalanchePageThemeCss, readCodevalanchePageTheme } from "@/lib/desktop/codevalanchePageTheme"
import { readCodevalanchePageFrameMessage, type PageFrameMessage, type PageScroll } from "@/lib/desktop/codevalanchePageFrameMessages"
import { handleCodevalancheStudioExternalLinkClick, resolveCodevalancheStudioExternalLinkUrl } from "./codevalancheStudioExternalLinkOpen"
import {
  CODEVALANCHE_LIVE_VISUAL_FRAME_LOADS_PER_DRAWING,
  CODEVALANCHE_LIVE_VISUAL_FRAME_SANDBOX,
} from "@/lib/desktop/codevalancheDesktopLiveVisualFrame"
import {
  CODEVALANCHE_PAGE_FRAME_CONNECT,
  CODEVALANCHE_PAGE_FRAME_READY,
  CODEVALANCHE_PAGE_FRAME_ROUTE,
  isCodevalanchePageSource,
} from "@/lib/desktop/codevalancheDesktopPageFrame"
import { zoomCodevalancheWindowByWheel } from "./useCodevalancheDesktopMenuKeyboard"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

/** What the comment layer hears from the page. Any of these may be forged by the page's own scripts. */
export type PageFrameCommentEvent = Exclude<PageFrameMessage, { board: BoardBounds } | { link: string } | { scroll: PageScroll } | { exported: string } | { selection: string } | { wheelZoom: number }>
/** What the comment layer may ask the displayed page: comment mode, a description of its elements, mark positions. */
export type PageFrameControl = {
  board: (selector: string | null, listen?: (bounds: BoardBounds) => void) => void
  pan: (dy: number) => void
  edit: (on: boolean) => void
  preview: (changes: readonly PageChange[]) => void
  region: (rect: PageFrameRect) => void
  comment: (on: boolean) => void
  snapshot: () => void
  locate: (items: readonly { id: string; element: number }[], flash?: number) => void
  /** The page as drawn now (canvases as pictures), or null when it does not answer in time. */
  exportDocument: () => Promise<string | null>
  /** The words selected in the page; empty when there are none or it does not answer in time. */
  selection: () => Promise<string>
}
type PageFrameProps = {
  source: string
  title: string
  onOpenPageLink?: (href: string) => void
  onCommentEvent?: (event: PageFrameCommentEvent) => void
  /** Called with the displayed version's control once it has drawn, and with null when it goes. */
  onControl?: (control: PageFrameControl | null) => void
}

function themeCss(frame: HTMLIFrameElement | null, defaults: string) {
  const mode = document.documentElement.classList.contains("dark") ? "dark" : "light"
  if (frame) frame.style.colorScheme = mode
  const css = codevalanchePageThemeCss(readCodevalanchePageTheme(), mode)
  return css.length + defaults.length <= 16_384 ? defaults + css : css
}

export function CodevalancheStudioPageFrame(props: PageFrameProps) {
  const valid = useMemo(() => isCodevalanchePageSource(props.source), [props.source])
  return valid ? <PageRevisions {...props} /> : <Banner tone="warning">{studioT("studio.artifacts.unsupported")}</Banner>
}

function PageRevisions({ source, title, onOpenPageLink, onCommentEvent, onControl }: PageFrameProps) {
  const [shown, setShown] = useState(source)
  const scroll = useRef<PageScroll | null>(null)
  const versions = shown === source ? [source] : [shown, source]
  return <div className="relative flex min-h-0 w-full flex-1 flex-col">
    {versions.map(version => <div key={version} className={version === shown ? "flex min-h-0 flex-1 flex-col" : "invisible absolute inset-0 flex flex-col"}>
      <PageDocument source={version} title={title} onOpenPageLink={onOpenPageLink} onCommentEvent={onCommentEvent} onControl={onControl} scroll={scroll}
        visible={version === shown} onDraw={() => { if (version === source) setShown(version) }} />
    </div>)}
  </div>
}

function PageDocument({ source, title, onOpenPageLink, onCommentEvent, onControl, scroll, visible, onDraw }: PageFrameProps & {
  scroll: RefObject<PageScroll | null>; visible: boolean; onDraw: () => void
}) {
  const defaults = useMemo(() => pageDocumentDefaults(source), [source])
  const loads = useRef(0)
  const frame = useRef<HTMLIFrameElement>(null)
  const observeBoard = useRef<((bounds: BoardBounds) => void) | undefined>(undefined)
  const pendingExport = useRef<{ result: Promise<string | null>; finish: (html: string | null) => void } | null>(null)
  const pendingSelection = useRef<((words: string) => void) | null>(null)
  const port = useRef<MessagePort | null>(null)
  const sentTheme = useRef<string | null>(null)
  const [phase, setPhase] = useState<"connecting" | "ready" | "failed">("connecting")
  const [link, setLink] = useState<string | null>(null)
  const latest = useRef({ visible, onDraw, onOpenPageLink, onCommentEvent })
  latest.current = { visible, onDraw, onOpenPageLink, onCommentEvent }

  useEffect(() => {
    if (!onControl || !visible || phase !== "ready") return
    const post = (message: object) => port.current?.postMessage(message)
    const handle: PageFrameControl = {
      board: (selector, listen) => { observeBoard.current = listen; post({ type: "cv-page-board", selector }) },
      pan: dy => post({ type: "cv-page-pan", dy }),
      edit: on => post({ type: "cv-page-edit", on }),
      preview: changes => post({ type: "cv-page-preview", changes }),
      region: rect => post({ type: "cv-page-region", rect }),
      comment: on => post({ type: "cv-page-comment", on }),
      snapshot: () => post({ type: "cv-page-snapshot" }),
      exportDocument: () => {
        if (pendingExport.current) return pendingExport.current.result
        let resolve!: (html: string | null) => void
        const result = new Promise<string | null>(done => { resolve = done })
        const timer = window.setTimeout(() => finish(null), 8000)
        const finish = (html: string | null) => {
          window.clearTimeout(timer)
          pendingExport.current = null
          resolve(html)
        }
        pendingExport.current = { result, finish }
        post({ type: "cv-page-export" })
        return result
      },
      selection: () => new Promise(resolve => {
        pendingSelection.current?.("")
        const timer = window.setTimeout(() => finish(""), 2000)
        const finish = (words: string) => {
          window.clearTimeout(timer)
          pendingSelection.current = null
          resolve(words)
        }
        pendingSelection.current = finish
        post({ type: "cv-page-selection" })
      }),
      locate: (items, flash) => post({ type: "cv-page-locate", items: items.slice(0, 500).map(({ id, element }) => ({ id, element })), ...(flash === undefined ? {} : { flash }) }),
    }
    onControl(handle)
    return () => onControl(null)
  }, [onControl, visible, phase])

  useEffect(() => {
    if (phase !== "ready") return
    // A stylesheet load can emit several mutations. Read the palette only
    // once per frame and never restyle the document for unrelated changes.
    let pending = 0
    const update = () => {
      if (pending) return
      pending = requestAnimationFrame(() => {
        pending = 0
        if (!port.current) return
        const css = themeCss(frame.current, defaults)
        if (sentTheme.current === css) return
        port.current.postMessage({ type: "cv-page-theme", css })
        sentTheme.current = css
      })
    }
    const observer = new MutationObserver(update)
    observer.observe(document.documentElement, { attributes: true })
    observer.observe(document.head, { childList: true, subtree: true, characterData: true })
    return () => {
      observer.disconnect()
      if (pending) cancelAnimationFrame(pending)
    }
  }, [phase, defaults])

  useEffect(() => () => { pendingExport.current?.finish(null); pendingSelection.current?.(""); port.current?.close() }, [])
  useEffect(() => {
    if (phase !== "connecting") return
    const timeout = window.setTimeout(() => {
      port.current?.close()
      port.current = null
      setPhase("failed")
      latest.current.onDraw()
    }, 10_000)
    return () => window.clearTimeout(timeout)
  }, [phase])

  if (phase === "failed") return <Banner tone="warning">{studioT("studio.artifacts.error")}</Banner>
  return (
    <>
    {link && <div className="flex items-center gap-[var(--ui-space-sm)] bg-[var(--cv-surface)] text-[var(--cv-fg)]">
      {link.startsWith("codevalanche:") ? <Button size="sm" onClick={() => { onOpenPageLink?.(link); setLink(null) }}>{studioT("studio.artifacts.openPage")}</Button>
        : <a href={link} target="_blank" rel="noopener noreferrer" onClick={event => { handleCodevalancheStudioExternalLinkClick(event, link); setLink(null) }}>{studioT("studio.artifacts.openBrowser")} · {new URL(link).hostname}</a>}
      <Button size="sm" onClick={() => setLink(null)}>{studioT("studio.core.dismiss")}</Button>
    </div>}
    <iframe
      ref={frame}
      data-testid={visible ? "artifact-html" : undefined}
      className="block min-h-0 w-full flex-1 border-0 bg-[var(--cv-surface)]"
      title={title}
      src={CODEVALANCHE_PAGE_FRAME_ROUTE}
      sandbox={CODEVALANCHE_LIVE_VISUAL_FRAME_SANDBOX}
      referrerPolicy="no-referrer"
      onLoad={event => {
        loads.current++
        if (loads.current > CODEVALANCHE_LIVE_VISUAL_FRAME_LOADS_PER_DRAWING) {
          port.current?.close()
          setPhase("failed")
          latest.current.onDraw()
          return
        }
        if (loads.current !== 1) return
        const channel = new MessageChannel()
        port.current = channel.port1
        let sent = false
        channel.port1.onmessage = message => {
          if (!sent && message.data === CODEVALANCHE_PAGE_FRAME_READY) {
            sent = true
            sentTheme.current = themeCss(frame.current, defaults)
            channel.port1.postMessage({ source, css: sentTheme.current, scroll: scroll.current })
            return
          }
          if (!sent) return
          if (message.data === "cv-page-drawn") {
            setPhase("ready")
            latest.current.onDraw()
            return
          }
          const value = readCodevalanchePageFrameMessage(message.data)
          if (!latest.current.visible || !value) return
          if ("board" in value) { observeBoard.current?.(value.board); return }
          if ("scroll" in value) { scroll.current = value.scroll; return }
          if ("wheelZoom" in value) {
            if (frame.current?.matches(":hover") && !frame.current.closest("[data-own-wheel-zoom]")) zoomCodevalancheWindowByWheel(value.wheelZoom)
            return
          }
          if ("exported" in value) { pendingExport.current?.finish(value.exported); return }
          if ("selection" in value) { pendingSelection.current?.(value.selection); return }
          if (!("link" in value)) { latest.current.onCommentEvent?.(value); return }
          const internal = latest.current.onOpenPageLink && readPageLink(value.link)
          const href = internal ? value.link : resolveCodevalancheStudioExternalLinkUrl(value.link, window.location.href)
          if (href) setLink(href)
        }
        event.currentTarget.contentWindow?.postMessage(CODEVALANCHE_PAGE_FRAME_CONNECT, "*", [channel.port2])
      }}
    />
    </>
  )
}
