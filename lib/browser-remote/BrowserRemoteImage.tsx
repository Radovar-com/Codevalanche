"use client"

import { forwardRef, type ImgHTMLAttributes } from "react"

type StaticBrowserImage = { src: string; width?: number; height?: number }
export type BrowserRemoteImageProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> & {
  src: string | StaticBrowserImage | { default: StaticBrowserImage }
  unoptimized?: boolean
  priority?: boolean
  fill?: boolean
  onLoadingComplete?: (image: HTMLImageElement) => void
}

/** Native optimization is absent: only explicit viewer assets/image data render. */
const BrowserRemoteImage = forwardRef<HTMLImageElement, BrowserRemoteImageProps>(function BrowserRemoteImage({ src, unoptimized: _unoptimized, priority, fill, width, height, style, loading, onLoad, onLoadingComplete, ...props }, ref) {
  const metadata = typeof src === "string" ? null : "default" in src ? src.default : src
  const value = typeof src === "string" ? src : metadata!.src
  return <img {...props} ref={ref} src={publicImageSource(value)}
    width={fill ? undefined : width ?? metadata?.width} height={fill ? undefined : height ?? metadata?.height}
    loading={loading ?? (priority ? "eager" : "lazy")} decoding={props.decoding ?? "async"}
    fetchPriority={priority ? "high" : props.fetchPriority}
    style={fill ? { position: "absolute", inset: 0, width: "100%", height: "100%", ...style } : style}
    onLoad={event => { onLoad?.(event); onLoadingComplete?.(event.currentTarget) }} />
})
export default BrowserRemoteImage

function publicImageSource(value: string): string | undefined {
  if (/^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml);/iu.test(value)) return value
  const origin = typeof location === "undefined" ? "https://browser.local" : location.origin
  try {
    const url = new URL(value, origin)
    if (url.origin !== origin || url.username || url.password || !["http:", "https:", "blob:"].includes(url.protocol)) return undefined
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return undefined
    return value
  } catch { return undefined }
}
