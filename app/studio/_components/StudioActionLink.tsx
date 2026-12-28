"use client"

import { useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef } from "react"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { openCodevalancheStudioLocalLink } from "./codevalancheStudioLocalLinkOpen"
import { StudioActionError } from "./StudioActionError"

export function StudioActionLink({ href, workspaceId, useStudioBrowser, onClick, ...props }:
  ComponentPropsWithoutRef<"a"> & { href: string; workspaceId: string | null; useStudioBrowser: boolean }) {
  const anchor = useRef<HTMLAnchorElement>(null)
  const [status, setStatus] = useState<"idle" | "opening" | "failed" | "retrying">("idle")
  function open() {
    if (status === "opening" || status === "retrying") return
    setStatus(status === "failed" ? "retrying" : "opening")
    const onResult = (opened: boolean) => setStatus(opened ? "idle" : "failed")
    void openCodevalancheStudioLocalLink({ url: href, workspaceId, onResult }).catch(() => onResult(false))
  }
  return <>
    <a {...props} href={href} ref={anchor} onClick={event => {
      if (!useStudioBrowser || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        onClick?.(event)
        return
      }
      event.preventDefault()
      open()
    }} />
    {status === "failed" || status === "retrying" ? <LinkFailure busy={status === "retrying"} onRetry={open} onDismiss={() => {
      setStatus(status === "retrying" ? "opening" : "idle")
      anchor.current?.focus({ preventScroll: true })
    }} /> : null}
  </>
}

// Keep the line in the scrolling answer, out of the paragraph's line boxes.
// Flip above the link at the bottom of the transcript, never over the editor.
function LinkFailure({ onRetry, onDismiss, busy }: { onRetry: () => void; onDismiss: () => void; busy: boolean }) {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const row = ref.current
    const origin = row?.parentElement
    const link = origin?.previousElementSibling
    const paragraph = link?.parentElement
    if (!row || !origin || !link || !paragraph) return
    const viewport = link.closest(".overflow-auto") ?? document.documentElement
    const place = () => {
      const area = viewport.getBoundingClientRect()
      const column = paragraph.getBoundingClientRect()
      const target = link.getBoundingClientRect()
      row.style.maxWidth = Math.min(area.width, column.width) + "px"
      const point = origin.getBoundingClientRect()
      const box = row.getBoundingClientRect()
      const rtl = getComputedStyle(paragraph).direction === "rtl"
      const start = rtl ? target.right - box.width : target.left
      const x = Math.max(column.left, Math.min(start, column.right - box.width))
      const above = target.bottom + box.height > Math.min(area.bottom, window.innerHeight)
      row.style.left = (x - point.left) + "px"
      row.style.top = ((above ? target.top - box.height : target.bottom) - point.top) + "px"
    }
    const observer = new ResizeObserver(place)
    observer.observe(viewport)
    observer.observe(paragraph)
    viewport.addEventListener("scroll", place)
    place()
    return () => {
      observer.disconnect()
      viewport.removeEventListener("scroll", place)
    }
  }, [])
  return (
    <span className="relative">
      <span ref={ref} className="absolute z-10 w-max rounded-[var(--cv-radius-control)] bg-[var(--cv-surface)] px-1 py-0.5">
        <StudioActionError busy={busy} message={studioT("studio.links.openFailed")} onRetry={onRetry} onDismiss={onDismiss} />
      </span>
    </span>
  )
}
