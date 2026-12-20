"use client"
import { forwardRef, type AnchorHTMLAttributes, type MouseEvent } from "react"
import { resolveBrowserRemoteHref } from "./browserRemoteNavigation.ts"
import { useBrowserRemoteNavigation } from "./browserRemoteNextNavigation.tsx"

type LinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & {
  href: string | { pathname?: string; query?: Record<string, string | number | boolean | null | undefined>; hash?: string }
  replace?: boolean
  scroll?: boolean
  prefetch?: boolean | null
}
/** Real browser links keep local history, new tabs and keyboard activation. */
const BrowserRemoteLink = forwardRef<HTMLAnchorElement, LinkProps>(function BrowserRemoteLink({ href, replace, scroll: _scroll, prefetch: _prefetch, onClick, ...props }, ref) {
  const navigation = useBrowserRemoteNavigation()
  const serialized = typeof href === "string" ? href : serializeHref(href)
  let target = serialized
  let studio = false
  try {
    target = resolveBrowserRemoteHref(serialized, { origin: window.location.origin, entryPath: new URL(navigation.snapshot.href, window.location.origin).pathname })
    studio = true
  } catch { /* External references remain ordinary browser links. */ }
  function click(event: MouseEvent<HTMLAnchorElement>) {
    onClick?.(event)
    if (!studio || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || props.target === "_blank" || props.download != null) return
    event.preventDefault()
    if (replace) navigation.router.replace(target)
    else navigation.router.push(target)
  }
  return <a {...props} href={target} onClick={click} ref={ref} />
})
export default BrowserRemoteLink

function serializeHref(href: Exclude<LinkProps["href"], string>): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(href.query ?? {})) if (value != null) query.set(key, String(value))
  return `${href.pathname ?? "/studio"}${query.size ? `?${query}` : ""}${href.hash ? `#${href.hash.replace(/^#/u, "")}` : ""}`
}
