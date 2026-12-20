import { BrowserRemoteError } from "./browserRemoteErrors.mjs"

type BrowserRemoteNavigationOptions = { origin: string; entryPath?: string }
type BrowserRemoteNavigationSnapshot = { href: string; searchParams: URLSearchParams }
export type BrowserRemoteNavigationChange = BrowserRemoteNavigationSnapshot & { reload: boolean }
export type BrowserRemoteNavigationHost = BrowserRemoteNavigationOptions & {
  location: Pick<Location, "href">
  history: Pick<History, "pushState" | "replaceState" | "back" | "forward">
  addEventListener: (name: "popstate", listener: () => void) => void
  removeEventListener: (name: "popstate", listener: () => void) => void
}
export function resolveBrowserRemoteHref(href: string, options: BrowserRemoteNavigationOptions): string {
  const origin = new URL(options.origin).origin
  const entryPath = options.entryPath ?? "/browser-remote"
  const url = new URL(href, origin)
  if (url.origin !== origin || url.username || url.password || !["/studio", entryPath].includes(url.pathname)) {
    throw new BrowserRemoteError("browser_remote_navigation_unavailable")
  }
  return `${entryPath}${url.search}${url.hash}`
}
export function createBrowserRemoteNavigation(host: BrowserRemoteNavigationHost) {
  const read = () => {
    const url = new URL(host.location.href)
    return { href: `${url.pathname}${url.search}${url.hash}`, searchParams: url.searchParams }
  }
  const listeners = new Set<(snapshot: BrowserRemoteNavigationChange) => void>()
  let snapshot = read()
  const publish = (reload: boolean) => {
    snapshot = read()
    for (const listener of listeners) listener({ ...snapshot, reload })
  }
  const originalPush = host.history.pushState
  const originalReplace = host.history.replaceState
  const navigate = (href: string, replace: boolean) => {
    const target = resolveBrowserRemoteHref(href, host)
    const update = replace ? originalReplace : originalPush
    update.call(host.history, null, "", target)
    publish(true)
  }
  const popstate = () => publish(true)
  const push: History["pushState"] = (data, title, url) => {
    originalPush.call(host.history, data, title, url == null ? url : resolveBrowserRemoteHref(String(url), host))
    // Same-project conversation switching has already started its slice read.
    // Publishing query state lets that canonical owner finish without asking
    // for a second full bootstrap. Cross-project/direct history still loads PC.
    const previousWorkspace = snapshot.searchParams.get("workspaceId")
    publish(read().searchParams.get("workspaceId") !== previousWorkspace)
  }
  const replace: History["replaceState"] = (data, title, url) => {
    originalReplace.call(host.history, data, title, url == null ? url : resolveBrowserRemoteHref(String(url), host))
    const previousWorkspace = snapshot.searchParams.get("workspaceId")
    publish(read().searchParams.get("workspaceId") !== previousWorkspace)
  }
  return {
    get snapshot() { return snapshot },
    subscribe: (listener: (snapshot: BrowserRemoteNavigationChange) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    install: () => {
      host.history.pushState = push
      host.history.replaceState = replace
      host.addEventListener("popstate", popstate)
      return () => {
        if (host.history.pushState === push) host.history.pushState = originalPush
        if (host.history.replaceState === replace) host.history.replaceState = originalReplace
        host.removeEventListener("popstate", popstate)
      }
    },
    router: {
      push: (href: string) => navigate(href, false),
      replace: (href: string) => navigate(href, true),
      refresh: () => publish(true),
      prefetch: (_href: string) => {},
      back: () => host.history.back(), forward: () => host.history.forward(),
    },
  }
}
export type BrowserRemoteNavigation = ReturnType<typeof createBrowserRemoteNavigation>
