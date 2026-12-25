"use client"
import { useEffect, useRef, useState } from "react"

// The chat never mounts page HTML. Capture only visible previews, one at a time
// across cards, and keep only downsampled pixels for the current page revision.
let queue = Promise.resolve()

// Page pixels can contain private text. Keep this renderer-local, bound the
// encoded strings, and never write them to a profile shared across accounts.
const images = new Map<string, string>()
const MAX_ENTRIES = 48
const MAX_CHARS = 6 * 1024 * 1024
let storedChars = 0

function remembered(key: string) {
  const url = images.get(key)
  if (url) {
    images.delete(key)
    images.set(key, url)
  }
  return url
}

function remember(key: string, url: string) {
  if (url.length > MAX_CHARS || !url.startsWith("data:image/")) return
  storedChars -= images.get(key)?.length ?? 0
  images.set(key, url)
  storedChars += url.length
  while (images.size > MAX_ENTRIES || storedChars > MAX_CHARS) {
    const oldest = images.entries().next().value
    if (!oldest) break
    images.delete(oldest[0])
    storedChars -= oldest[1].length
  }
}

export function FrameImage({ workspaceId, pageId, version, width, height, w, h, label }: {
  workspaceId: string; pageId: string; version: number; width: number; height: number; w: number; h: number; label: string
}) {
  const target = useRef<SVGGElement>(null)
  const identity = JSON.stringify([workspaceId, pageId, version, width, height])
  const [image, setImage] = useState<{ identity: string; url: string } | null>(null)
  const src = image?.identity === identity ? image.url : ""
  useEffect(() => {
    const node = target.current
    if (!node || !workspaceId || !Number.isSafeInteger(version) || version < 1) return
    let pending: AbortController | undefined
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) {
        pending?.abort()
        pending = undefined
        return
      }
      if (pending) return
      const cacheKey = () => JSON.stringify([identity, document.documentElement.classList.contains("dark")])
      const show = (url: string) => {
        setImage({ identity, url })
        observer.disconnect()
      }
      const cached = remembered(cacheKey())
      if (cached) { show(cached); return }
      pending = new AbortController()
      const { signal } = pending
      queue = queue.then(async () => {
        if (signal.aborted) return
        const { capturePageBitmap } = await import("./usePageCommentImages")
        if (signal.aborted) return
        // Other visible cards may have completed while this job was queued.
        const key = cacheKey()
        const previous = remembered(key)
        if (previous) { show(previous); return }
        const scale = Math.min(1, 2400 / width, 2400 / height)
        const bitmap = await capturePageBitmap({ workspaceId, pageId, version }, {
          width: Math.max(32, Math.round(width * scale)), height: Math.max(32, Math.round(height * scale)), scrollX: 0, scrollY: 0,
        }, signal)
        if (!bitmap) return
        try {
          if (signal.aborted) return
          const canvas = document.createElement("canvas")
          const ratio = Math.min(1, 480 / bitmap.width, 320 / bitmap.height)
          canvas.width = Math.max(1, Math.round(bitmap.width * ratio))
          canvas.height = Math.max(1, Math.round(bitmap.height * ratio))
          const ctx = canvas.getContext("2d")
          if (!ctx) return
          ctx.imageSmoothingQuality = "high"
          ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
          const url = canvas.toDataURL("image/webp", .9)
          remember(key, url)
          show(url)
        } finally { bitmap.close() }
      }).catch(() => { /* Keep the title when a capture is unavailable. */ })
    })
    // WebKit never reports an SVG group as visible, only the picture around it.
    observer.observe(node.ownerSVGElement ?? node)
    return () => { observer.disconnect(); pending?.abort() }
  }, [identity, workspaceId, pageId, version, width, height])
  return <g ref={target}>
    <rect width={w} height={h} rx={Math.min(4, w / 8, h / 8)} fill="currentColor" fillOpacity=".08" />
    {src ? <image className="cv-board-thumbnail" href={src} width={w} height={h} preserveAspectRatio="none" /> :
      w > 16 && h > 13 && <text x={w / 2} y={h / 2} textAnchor="middle" dominantBaseline="central"
        fill="var(--ui-text-primary)" fontSize="9" fontWeight="500">{label}</text>}
  </g>
}

/** A single page's first screen, at a desktop size, for its card in the conversation. */
export const PAGE_THUMBNAIL_SIZE = { width: 1280, height: 800 } as const
export function PageThumbnail({ workspaceId, pageId, version, label }: { workspaceId: string; pageId: string; version: number; label: string }) {
  const { width, height } = PAGE_THUMBNAIL_SIZE
  return <svg data-testid="page-thumbnail" viewBox="0 0 320 200" aria-hidden="true" focusable="false" preserveAspectRatio="xMidYMin slice"
    className="block size-full bg-[var(--ui-bg-page)] text-[var(--ui-brand-accent)]">
    <FrameImage key={JSON.stringify([workspaceId, pageId, version])} workspaceId={workspaceId} pageId={pageId} version={version}
      width={width} height={height} w={320} h={200} label={label} />
  </svg>
}
