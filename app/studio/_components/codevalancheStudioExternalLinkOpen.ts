import type { MouseEvent as ReactMouseEvent } from "react"

import {
  openCodevalancheDesktopExternalWithBrowserFallback,
  resolveCodevalancheDesktopExternalHost,
} from "@/lib/desktop/codevalancheDesktopHostContract"

/**
 * OPENING A WEB ADDRESS IN THE PERSON'S OWN BROWSER (owner, 14 Oct 2026).
 *
 * In the desktop shell the window has no handler for a page asking to open a
 * new one, so every `<a target="_blank">` was silently swallowed: a link in an
 * answer did nothing at all. The shell has one supported way out -- the host's
 * `openExternal`, which hands the address to the system browser -- and this is
 * the one place a link in an answer uses it. Outside the shell (the web build,
 * a browser tab) there is no host, the anchor is left alone, and
 * `target="_blank"` does what it always did, modifier keys included.
 */

/** The click an anchor receives: the main button's `click`, or the other buttons' `auxclick`. */
export type CodevalancheStudioExternalLinkEvent = Pick<
  ReactMouseEvent<HTMLElement>,
  "button" | "defaultPrevented" | "preventDefault" | "type"
>

/**
 * The absolute http(s) address a link names (a protocol-relative `//host/path`
 * takes the page's scheme, as the anchor itself would), or null for anything
 * that is not a web address: `mailto:`, a path, a script.
 */
export function resolveCodevalancheStudioExternalLinkUrl(href: unknown, baseHref?: string): string | null {
  if (typeof href !== "string") return null
  const value = href.trim()
  // Only an address with a host in it: a path is the app's own, whatever page it is read on.
  if (!/^(?:https?:)?\/\//iu.test(value)) return null
  try {
    const url = new URL(value, baseHref)
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null
  } catch {
    return null
  }
}

/**
 * Release history lives on the site, not in the app (owner, 30 Oct 2026): every
 * "View release history" in the app opens this page in the person's browser.
 */
export const CODEVALANCHE_RELEASE_HISTORY_URL = "https://codevalanche.com/changelog.html"

export function openCodevalancheReleaseHistory(): void {
  openCodevalancheStudioExternalUrl(CODEVALANCHE_RELEASE_HISTORY_URL)
}

/** Hands a web address to the system browser: through the desktop shell when there is one, in a new tab otherwise. */
export function openCodevalancheStudioExternalUrl(url: string): void {
  void openCodevalancheDesktopExternalWithBrowserFallback(
    resolveCodevalancheDesktopExternalHost(window),
    url,
    (target, name, features) => window.open(target, name, features),
  )
}

/**
 * `onClick` and `onAuxClick` for an external anchor. In the desktop shell the
 * main button -- with or without a modifier, since the shell has no new window
 * to give it -- and the middle button open the system browser instead, and the
 * anchor's own navigation is cancelled. Anywhere else, or for any other
 * button, nothing happens here and the browser keeps what it does.
 */
export function handleCodevalancheStudioExternalLinkClick(
  event: CodevalancheStudioExternalLinkEvent,
  href: string | null | undefined,
): void {
  if (event.defaultPrevented || typeof window === "undefined") return
  if (event.type === "auxclick" ? event.button !== 1 : event.button !== 0) return
  const host = resolveCodevalancheDesktopExternalHost(window)
  if (!host) return
  const url = resolveCodevalancheStudioExternalLinkUrl(href, window.location.href)
  if (!url) return
  event.preventDefault()
  void openCodevalancheDesktopExternalWithBrowserFallback(host, url, (target, name, features) => window.open(target, name, features))
}
