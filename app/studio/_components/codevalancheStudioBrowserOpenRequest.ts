/**
 * "Open this address in the built-in browser", asked by any surface and
 * carried out by the Browser panel.
 *
 * Q14 (QA night, 25 Sep 2026, 0.2.7811): the agent's answer said the app was
 * running at http://127.0.0.1:3401; clicking that link did not open it in the
 * Browser panel (the panel was open on a blank tab and nothing navigated).
 * Settings ▸ Browser said "Local links open in: Built-in browser", but that
 * setting was read only by the Browser panel's own address bar: a link in the
 * conversation was a plain `<a target="_blank">`. Now a local link
 * (localhost, 127.0.0.1, [::1]) in the conversation asks for the built-in
 * browser here; the shell opens the side panel on its Browser tab, and the
 * panel opens the address — on the project's preview tab when the address is
 * the preview. External links keep what they did. (Report 15, 7 Oct 2026: in
 * the desktop app a link now lands in a page tab, focusing the one already on
 * that address; see `resolveCodevalancheStudioBrowserLinkTarget`.)
 *
 * The same request is how the agent's `browser_open` puts a page on screen
 * (Q10), after the person allowed that site in the conversation.
 *
 * A request made while the Browser panel is not mounted waits here until the
 * panel mounts and takes it; the window event tells a mounted panel (and the
 * shell) at once. Bounded: an address nobody takes within a minute is dropped.
 *
 * Lot C · C6: the panel answers each request with the tab it put the address
 * in (`reportCodevalancheStudioBrowserOpenServed`), and the agent's
 * `browser_open` waits for THAT answer (`openCodevalancheStudioBrowserPageForAgent`).
 * RETIRED HERE: fire-and-forget, after which `browser_open` took the first
 * visible tab on the same page — possibly one that was there before the
 * request — and, after its wait, any visible tab on the same site, even when
 * the panel never opened anything.
 */

export type CodevalancheStudioBrowserOpenSource = "link" | "agent"

export type CodevalancheStudioBrowserOpenRequest = {
  readonly id: number
  readonly url: string
  /** The project the address belongs to; null when the caller cannot say. */
  readonly workspaceId: string | null
  /** `link`: follows Settings ▸ Browser. `agent`: always the built-in browser, where the agent works. */
  readonly source: CodevalancheStudioBrowserOpenSource
  /**
   * The conversation whose tabs take the address (owner, 12 Oct 2026: the
   * open tabs are each conversation's): the one whose run asked. Null: the
   * conversation on screen (a link the person clicked there).
   */
  readonly conversationId: string | null
  readonly requestedAt: number
  /** "Record my app" under an answer: the page opens with the recording controls. */
  readonly record?: boolean
}

const CODEVALANCHE_STUDIO_BROWSER_OPEN_EVENT = "codevalanche:studio-browser-open-request"
const PENDING_LIMIT = 8
const PENDING_TTL_MS = 60_000

let nextRequestId = 0
let pendingRequests: CodevalancheStudioBrowserOpenRequest[] = []

/** An http(s) address on this machine: localhost, 127.0.0.1 or [::1]. */
export function isCodevalancheStudioLocalHttpLink(value: string | null | undefined): boolean {
  if (!value) return false
  try {
    const url = new URL(value)
    if (url.protocol !== "http:" && url.protocol !== "https:") return false
    const host = url.hostname.toLowerCase()
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1"
  } catch {
    return false
  }
}

export function requestCodevalancheStudioBrowserOpen(input: {
  url: string
  workspaceId?: string | null
  conversationId?: string | null
  source: CodevalancheStudioBrowserOpenSource
  record?: boolean
  now?: number
}): CodevalancheStudioBrowserOpenRequest | null {
  let url: string
  try {
    const parsed = new URL(input.url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    url = parsed.href
  } catch {
    return null
  }
  const now = input.now ?? Date.now()
  const request: CodevalancheStudioBrowserOpenRequest = {
    id: ++nextRequestId,
    url,
    workspaceId: input.workspaceId?.trim() || null,
    source: input.source,
    conversationId: input.conversationId?.trim() || null,
    requestedAt: now,
    ...(input.record ? { record: true } : {}),
  }
  pendingRequests = [...pendingRequests.filter((entry) => now - entry.requestedAt < PENDING_TTL_MS), request]
    .slice(-PENDING_LIMIT)
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_BROWSER_OPEN_EVENT, { detail: request }))
  }
  return request
}

/**
 * Takes the waiting requests for one project (and those that named none), in
 * the order they were made. A taken request is gone: it opens once. One that
 * names a conversation is taken only by that conversation's tabs: an address
 * the agent opens in one conversation never lands in another's.
 */
export function takeCodevalancheStudioBrowserOpenRequests(
  workspaceId: string,
  now: number = Date.now(),
  conversationId: string | null = null,
): CodevalancheStudioBrowserOpenRequest[] {
  const live = pendingRequests.filter((entry) => now - entry.requestedAt < PENDING_TTL_MS)
  const taken = live.filter((entry) => (entry.workspaceId === null || entry.workspaceId === workspaceId)
    && (entry.conversationId === null || entry.conversationId === conversationId))
  pendingRequests = live.filter((entry) => !taken.includes(entry))
  return taken
}

export function subscribeCodevalancheStudioBrowserOpenRequests(
  handler: (request: CodevalancheStudioBrowserOpenRequest) => void,
): () => void {
  if (typeof window === "undefined") return () => {}
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<CodevalancheStudioBrowserOpenRequest>).detail
    if (detail && typeof detail.url === "string") handler(detail)
  }
  window.addEventListener(CODEVALANCHE_STUDIO_BROWSER_OPEN_EVENT, listener)
  return () => window.removeEventListener(CODEVALANCHE_STUDIO_BROWSER_OPEN_EVENT, listener)
}

/** The panel's answer to one request: the tab it opened, navigated or focused for it. */
type CodevalancheStudioBrowserOpenServed = {
  readonly requestId: number
  readonly tabId: string
  readonly servedAt: number
}

const CODEVALANCHE_STUDIO_BROWSER_OPEN_SERVED_EVENT = "codevalanche:studio-browser-open-served"
let servedRequests: CodevalancheStudioBrowserOpenServed[] = []

/**
 * The Browser panel says which tab took a request. Kept for a minute as well
 * as announced, because a mounted panel answers synchronously, inside the
 * request's own event, before the caller could listen.
 */
export function reportCodevalancheStudioBrowserOpenServed(input: {
  requestId: number
  tabId: string
  now?: number
}): void {
  const now = input.now ?? Date.now()
  const served: CodevalancheStudioBrowserOpenServed = { requestId: input.requestId, tabId: input.tabId, servedAt: now }
  servedRequests = [
    ...servedRequests.filter((entry) => now - entry.servedAt < PENDING_TTL_MS && entry.requestId !== input.requestId),
    served,
  ].slice(-PENDING_LIMIT)
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_BROWSER_OPEN_SERVED_EVENT, { detail: served }))
  }
}

function subscribeCodevalancheStudioBrowserOpenServed(
  handler: (served: CodevalancheStudioBrowserOpenServed) => void,
): () => void {
  if (typeof window === "undefined") return () => {}
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<CodevalancheStudioBrowserOpenServed>).detail
    if (detail && typeof detail.tabId === "string") handler(detail)
  }
  window.addEventListener(CODEVALANCHE_STUDIO_BROWSER_OPEN_SERVED_EVENT, listener)
  return () => window.removeEventListener(CODEVALANCHE_STUDIO_BROWSER_OPEN_SERVED_EVENT, listener)
}

/** A request nobody took yet leaves the queue: the caller stopped waiting, so it never opens later. */
function withdrawCodevalancheStudioBrowserOpenRequest(requestId: number): void {
  pendingRequests = pendingRequests.filter((entry) => entry.id !== requestId)
}

/**
 * The agent's `browser_open`, on the person's side: asks for the address in
 * the built-in browser and resolves with the tab the Browser panel put THIS
 * request in — or null when nothing took it within `timeoutMs` (or the run
 * stopped), in which case the request is withdrawn and never opens afterwards.
 * `conversationId`: the run's conversation; only its tabs take the address.
 */
export function openCodevalancheStudioBrowserPageForAgent(input: {
  url: string
  workspaceId: string | null
  conversationId?: string | null
  signal: AbortSignal
  timeoutMs: number
}): Promise<{ tabId: string } | null> {
  if (input.signal.aborted) return Promise.resolve(null)
  return new Promise((resolve) => {
    let request: CodevalancheStudioBrowserOpenRequest | null = null
    let settled = false
    const finish = (served: { tabId: string } | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsubscribe()
      input.signal.removeEventListener("abort", onAbort)
      if (!served && request) withdrawCodevalancheStudioBrowserOpenRequest(request.id)
      resolve(served)
    }
    const onAbort = () => finish(null)
    // Listening before asking: a later answer arrives as an event; one given
    // inside the request's own event is read back from the store below.
    const unsubscribe = subscribeCodevalancheStudioBrowserOpenServed((served) => {
      if (request && served.requestId === request.id) finish({ tabId: served.tabId })
    })
    const timer = setTimeout(() => finish(null), Math.max(0, input.timeoutMs))
    input.signal.addEventListener("abort", onAbort, { once: true })
    request = requestCodevalancheStudioBrowserOpen({ url: input.url, workspaceId: input.workspaceId, conversationId: input.conversationId, source: "agent" })
    if (!request) {
      finish(null)
      return
    }
    const requestId = request.id
    const answered = servedRequests.find((entry) => entry.requestId === requestId)
    if (answered) finish({ tabId: answered.tabId })
  })
}

/**
 * Which tab takes an address asked for from outside the panel (C6). The blank
 * tab on screen takes it, once: a second request read against the same tabs
 * (two requests drained together when the panel mounts, or two arriving before
 * it re-renders) gets a new tab, so each request is answered with its own tab.
 * The preview is never offered here: it is drawn in a frame that the agent's
 * tools cannot read, so the agent always gets a page tab.
 */
export function resolveCodevalancheStudioBrowserOpenTab(input: {
  activeTab: { readonly id: string; readonly kind: string; readonly url: string } | null
  takenTabIds: ReadonlySet<string>
  createTabId: () => string
}): { readonly tabId: string; readonly reuse: boolean } {
  const active = input.activeTab
  if (active && active.kind === "web" && !active.url && !input.takenTabIds.has(active.id)) {
    return { tabId: active.id, reuse: true }
  }
  return { tabId: input.createTabId(), reuse: false }
}

/** One spelling per address: `http://127.0.0.1:3403` and `http://127.0.0.1:3403/` are the same page. */
function normalizeCodevalancheStudioBrowserAddress(url: string): string | null {
  try {
    const parsed = new URL(url)
    parsed.hash = ""
    return parsed.href
  } catch {
    return null
  }
}

export type CodevalancheStudioBrowserLinkTarget =
  /** `navigateTo`: the link names a fragment the tab is not on - it goes there (a same-page jump). */
  | { readonly kind: "focus"; readonly tabId: string; readonly navigateTo: string | null }
  | { readonly kind: "preview" }
  | { readonly kind: "open" }

/**
 * Where a person's local link lands (owner report 15, 2026-10-07). The link
 * to the running preview used to show the "Workspace preview" tab, whose
 * sandboxed frame cannot run every dev server: a Vite 6 page refuses its own
 * scripts to that opaque origin, so the tab stayed blank beside a page tab on
 * the same address that worked. Now a link lands in ONE working tab: the page
 * tab already on that address, else a new page tab. The preview tab takes it
 * only where page tabs do not exist (the web build, no desktop browser).
 * A link to a fragment of the page a tab is on takes that tab to the fragment;
 * a link without one only focuses it (dropping a fragment would reload it).
 */
export function resolveCodevalancheStudioBrowserLinkTarget(input: {
  url: string
  previewUrl: string | null
  tabs: readonly { readonly id: string; readonly kind: string; readonly url: string }[]
  pageTabsAvailable: boolean
}): CodevalancheStudioBrowserLinkTarget {
  const address = normalizeCodevalancheStudioBrowserAddress(input.url)
  const open = address
    ? input.tabs.find((tab) => tab.kind === "web" && tab.url && normalizeCodevalancheStudioBrowserAddress(tab.url) === address)
    : undefined
  if (open) {
    const hash = new URL(input.url).hash
    const onHash = hash ? new URL(open.url).hash === hash : true
    return { kind: "focus", tabId: open.id, navigateTo: onHash ? null : new URL(input.url).href }
  }
  if (!input.pageTabsAvailable && isCodevalancheStudioPreviewAddress(input.url, input.previewUrl)) return { kind: "preview" }
  return { kind: "open" }
}

/**
 * Whether an address is the project's running preview (same origin, at its
 * root), so the panel shows the preview tab instead of a second copy of it.
 */
function isCodevalancheStudioPreviewAddress(url: string, previewUrl: string | null | undefined): boolean {
  if (!previewUrl) return false
  try {
    const target = new URL(url)
    const preview = new URL(previewUrl)
    return target.origin === preview.origin && (target.pathname === "/" || target.pathname === preview.pathname)
      && !target.search && !target.hash
  } catch {
    return false
  }
}
