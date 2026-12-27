"use client"

import { readBrowserAck } from "../../../lib/generated/contracts/browser-agent-replies.ts"
import { BROWSER_TAB_HOLD, BROWSER_TAB_RELEASE } from "../../../lib/generated/contracts/wire-constants/wire-constants.ts"
import { useEffect, useRef } from "react"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetch } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { studioRequest } from "../../../lib/client-runtime/studioRequest.ts"
import { codevalancheHeldAsks, type CodevalancheHeldAsks } from "../../../lib/client-runtime/codevalancheHeldAsks.ts"
import { openStateAnnouncements, type StateAnnouncements } from "../../../lib/desktop/notifications/stateAnnouncements.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import { readEmbeddedBrowserCommands, type EmbeddedBrowserCommand } from "./embeddedBrowserCommands.ts"
import { registerVisualProofBrowser } from "./codevalancheVisualProofClient.ts"
import { codevalancheStudioBrowserAgentActivity } from "./codevalancheStudioBrowserAgentActivity.ts"
import type { CodevalancheBrowserAction, CodevalancheBrowserToolResult } from "@/lib/desktop/codevalancheDesktopBrowserTools"

/** `owner`: the conversation whose tabs the request works (owner, 12 Oct 2026); set here, never by the run. */
type EmbeddedBrowserAgent = (request: CodevalancheBrowserAction & { workspaceId: string; owner?: string }) => Promise<CodevalancheBrowserToolResult>
/** Tab 6: the name and colour the cursor in the page shows for a run; null draws without a name. */
export type CodevalancheEmbeddedBrowserOverlayStyle = (runId: string) => { label: string; color: string } | null

/**
 * Puts a page on screen for ONE `browser_open` and resolves with the tab the
 * Browser panel put that request in, or null when nothing took the request in
 * time (C6). The shell wires it to `openCodevalancheStudioBrowserPageForAgent`.
 */
export type CodevalancheEmbeddedBrowserOpenPage = (
  url: string,
  /** `conversationId`: the run's conversation, whose tabs take the page. */
  options: { signal: AbortSignal; timeoutMs: number; conversationId?: string },
) => Promise<{ tabId: string } | null>

/**
 * Owner, 12 Oct 2026: the open tabs are each conversation's. A run works its
 * own conversation's tabs, and never reads or touches another conversation's,
 * the one on screen included.
 */
export type CodevalancheEmbeddedBrowserConversations = {
  /** The conversation a run belongs to; null when it cannot be told. */
  of: (runId: string) => Promise<string | null>
  onScreen: () => string | null
  /**
   * A conversation's own tabs (null: the one on screen), live whether or not
   * it is on screen: a run of a conversation that is not on screen keeps
   * browsing in them, hidden. Absent: only the conversation on screen has
   * tabs, and a run of another one is refused.
   */
  tabsOf?: (conversationId: string | null) => CodevalancheEmbeddedBrowserConversationTabs | null
}

/** One conversation's own tabs, as its run works them (codevalancheStudioBrowserConversationTabs.ts). */
export type CodevalancheEmbeddedBrowserConversationTabs = {
  /** The id its native tabs carry: the desktop browser shows a request naming it those tabs only, hidden ones included. */
  readonly owner: string
  /** Read-only provenance: a command's untrusted tab id is not display ownership. */
  owns?: (tabId: string) => boolean
  /** Opens the page in a new tab of the conversation, kept hidden; resolves once it loaded (null: it could not). */
  openHidden: (url: string, options: { signal: AbortSignal; timeoutMs: number }) => Promise<{ tabId: string } | null>
  /** Makes the conversation's tab live, re-opening it hidden at its address if it was let go; false: no such tab. */
  ensureLive: (tabId: string, options: { signal: AbortSignal }) => Promise<boolean>
  /** The conversation's tabs that are not live right now (let go), as a list shows them. */
  letGo: () => readonly { tabId: string; url: string }[]
}

/**
 * How long the server may hold one ask for commands while a run of the project
 * is live (C6). It answers the moment a command is queued, so this is not a
 * cadence: a run that never touches the browser costs one request per 25 s.
 * The server caps it at the same value (`CODEVALANCHE_EMBEDDED_BROWSER_MAX_WAIT_MS`).
 */
const CODEVALANCHE_EMBEDDED_BROWSER_LONG_POLL_MS = 25_000
/** After a failed or refused ask the worker waits this long before the next one: never a tight loop. */
const CODEVALANCHE_EMBEDDED_BROWSER_LONG_POLL_RETRY_MS = 5_000
/** With announcements: the longest the worker goes without asking, inside the 30 s a command waits to be taken. */
const CODEVALANCHE_EMBEDDED_BROWSER_QUIET_MS = 20_000

/**
 * The agent's browser worker for the project on screen (Q10), Browser panel
 * open or not.
 *
 * Lot C · C6 (25 Sep 2026): it REGISTERS when the project is put on screen —
 * the server offers the browser tools to a run only when a Studio registered
 * for its project before the run started — and ASKS FOR COMMANDS only while a
 * run of that project is live (`runActive`), because only a run creates them.
 * The ask is HELD by the server until a command is queued (up to 25 s), so a
 * command reaches the page in milliseconds and a quiet run costs one request
 * per 25 s. It holds one of the WebView's six connections to the sidecar, so
 * since 23 Dec 2026 it is only the way in while the shared notification stream
 * is away: while that delivers, a queued command is announced on it and the
 * worker asks once, holding nothing.
 * RETIRED HERE: one GET every 750 ms (plus, until registered, one call to the
 * desktop browser every 750 ms) for as long as a project was selected, run or
 * no run: ~80 requests a minute to the sidecar, against the owner's
 * five-second floor for Studio polling
 * (tests/gate/codevalanche-studio-poll-intervals.test.mts).
 */
export function useCodevalancheEmbeddedBrowserAgent(input: {
  workspaceId: string
  enabled: boolean
  /** A run of this project is live: commands can arrive, so the worker asks for them. */
  runActive: boolean
  /**
   * Q10: puts a page on screen in the built-in browser (the shell opens the
   * Browser panel on it). The agent's `browser_open` arrives here only after
   * the broker asked the person about the site. Absent: `open` is refused.
   */
  onOpenPage?: CodevalancheEmbeddedBrowserOpenPage
  conversations?: CodevalancheEmbeddedBrowserConversations
  overlayStyle?: CodevalancheEmbeddedBrowserOverlayStyle
}) {
  const overlayStyleRef = useRef(input.overlayStyle)
  overlayStyleRef.current = input.overlayStyle
  const onOpenPageRef = useRef(input.onOpenPage)
  onOpenPageRef.current = input.onOpenPage
  const conversationsRef = useRef(input.conversations)
  conversationsRef.current = input.conversations
  const runActiveRef = useRef(input.runActive)
  runActiveRef.current = input.runActive
  const workerRef = useRef<CodevalancheEmbeddedBrowserWorker | null>(null)
  useEffect(() => {
    if (!input.enabled || typeof window === "undefined") return
    const userBrowser = (window as typeof window & {
      codevalancheDesktop?: { userBrowser?: { agent?: EmbeddedBrowserAgent; onUserBrowserEvent?: CodevalancheEmbeddedBrowserTabEvents } }
    }).codevalancheDesktop?.userBrowser
    const agent = userBrowser?.agent
    if (typeof agent !== "function") return
    const onUserBrowserEvent = userBrowser?.onUserBrowserEvent
    const worker = createCodevalancheEmbeddedBrowserWorker({
      workspaceId: input.workspaceId,
      agent,
      tabEvents: typeof onUserBrowserEvent === "function" ? (listener) => onUserBrowserEvent(listener) : undefined,
      fetch: (url, init) => codevalancheRouteFetch(url, init),
      openPage: () => onOpenPageRef.current,
      conversations: () => conversationsRef.current,
      overlayStyle: () => overlayStyleRef.current,
      announcements: onHealthy => openStateAnnouncements("browser-commands", onHealthy),
    })
    const unregisterProof = typeof onUserBrowserEvent === "function" ? registerVisualProofBrowser(input.workspaceId, {
      agent,
      tabEvents: listener => onUserBrowserEvent(listener),
      open: async (url, options) => {
        const conversations = conversationsRef.current
        const tabs = conversations?.tabsOf?.(options.conversationId ?? null)
        if (!tabs) return null
        const hidden = conversations?.onScreen() !== options.conversationId
        const opened = await openCodevalancheEmbeddedBrowserPage({
          agent, workspaceId: input.workspaceId, url, signal: options.signal, timeoutMs: options.timeoutMs,
          tabEvents: listener => onUserBrowserEvent(listener), owner: tabs.owner, hidden, waitForLoad: true,
          conversationId: options.conversationId,
          openPage: hidden ? (address, wait) => tabs.openHidden(address, wait) : onOpenPageRef.current,
        })
        return opened.ok && typeof opened.result?.tabId === "string" ? { tabId: opened.result.tabId } : null
      },
      owner: conversationId => conversationsRef.current?.tabsOf?.(conversationId)?.owner ?? null,
    }) : () => undefined
    workerRef.current = worker
    worker.setRunActive(runActiveRef.current)
    // A reload never runs the cleanup below: say goodbye on the way out, so the
    // server does not keep offering the tools for a page that is gone. A page
    // kept in the back-forward cache keeps its worker and comes back as it was.
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) worker.dispose()
    }
    window.addEventListener("pagehide", onPageHide)
    return () => {
      window.removeEventListener("pagehide", onPageHide)
      unregisterProof()
      workerRef.current = null
      worker.dispose()
    }
  }, [input.workspaceId, input.enabled])
  useEffect(() => {
    workerRef.current?.setRunActive(input.runActive)
  }, [input.runActive])
}

export type CodevalancheEmbeddedBrowserWorker = {
  /** True while a run of the project is live: the worker asks for commands. */
  setRunActive: (active: boolean) => void
  /** The project left the screen (or the page is going): unregister and stop. */
  dispose: () => void
}

/**
 * The worker without React (C6), so its requests can be counted. One
 * registration now; one held ask at a time, only between `setRunActive(true)`
 * and `setRunActive(false)` (which lets the held ask go); one unregistration
 * on `dispose`.
 */
export function createCodevalancheEmbeddedBrowserWorker(input: {
  workspaceId: string
  agent: EmbeddedBrowserAgent
  /** The desktop browser's tab events: `browser_open` waits on them, not on a clock. */
  tabEvents?: CodevalancheEmbeddedBrowserTabEvents
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  openPage: () => CodevalancheEmbeddedBrowserOpenPage | undefined
  /** Absent: every command is served by the tabs on screen, as before conversations had their own. */
  conversations?: () => CodevalancheEmbeddedBrowserConversations | undefined
  clientId?: string
  /** Test seams; production uses the two constants above. */
  waitMs?: number
  retryMs?: number
  /** Passive renderer activity metadata; never gates or changes a browser action. */
  activity?: typeof codevalancheStudioBrowserAgentActivity
  overlayStyle?: () => CodevalancheEmbeddedBrowserOverlayStyle | undefined
  /** The app's own reduced-motion setting, sent with each drawing; the site's media query is never asked. */
  reducedMotion?: () => boolean
  /** COR-STOP3: the held ask lets its connection go while a Stop is under way. Test seam; production shares the page's one. */
  heldAsks?: CodevalancheHeldAsks
  /** The commands the app announces. Absent: every command is waited for with a held ask. */
  announcements?: (onHealthy: () => void) => StateAnnouncements
}): CodevalancheEmbeddedBrowserWorker {
  const workspaceId = input.workspaceId
  const activity = input.activity ?? codevalancheStudioBrowserAgentActivity
  const clientId = input.clientId ?? crypto.randomUUID()
  const waitMs = input.waitMs ?? CODEVALANCHE_EMBEDDED_BROWSER_LONG_POLL_MS
  const retryMs = input.retryMs ?? CODEVALANCHE_EMBEDDED_BROWSER_LONG_POLL_RETRY_MS
  const heldAsks = input.heldAsks ?? codevalancheHeldAsks
  const endpoint = codevalancheRoutePath("/api/codevalanche/workspaces/:param/browser-agent", workspaceId)
  const controller = new AbortController()
  let registered = false
  let registration: Promise<boolean> | null = null
  let runActive = false
  let looping = false
  // The ask the server is holding right now; the run ending lets it go.
  let heldAsk: AbortController | null = null
  let announced: StateAnnouncements | null = null
  let letHeldAskGo: (() => void) | null = null
  let wake: (() => void) | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  const post = (body: Record<string, unknown>) => input.fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, clientId }),
    signal: controller.signal,
  })

  // Tab 6, badge 8: the tabs of this project the person holds, as the server knows them.
  const postedHolds = new Set<string>()
  const reducedMotion = input.reducedMotion ?? (() => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true)
  function syncHolds() {
    if (!registered || controller.signal.aborted) return
    const wanted = new Set(activity.getHeldTabs().filter(entry => entry.workspaceId === workspaceId).map(entry => entry.tabId))
    for (const tabId of wanted) if (!postedHolds.has(tabId)) { postedHolds.add(tabId); sendHold(BROWSER_TAB_HOLD, tabId) }
    for (const tabId of [...postedHolds]) if (!wanted.has(tabId)) { postedHolds.delete(tabId); sendHold(BROWSER_TAB_RELEASE, tabId) }
  }
  // Only the server's yes makes a take-over or give-back true. A refused or
  // lost request is undone here, so the next activity change sends it again.
  const holdGenerations = new Map<string, number>()
  function sendHold(action: typeof BROWSER_TAB_HOLD | typeof BROWSER_TAB_RELEASE, tabId: string) {
    const generation = (holdGenerations.get(tabId) ?? 0) + 1
    holdGenerations.set(tabId, generation)
    void post({ action, tabId })
      .then(async response => response.ok && readBrowserAck(await response.json().catch(() => null)))
      .catch(() => false)
      .then(confirmed => {
        if (confirmed || controller.signal.aborted || holdGenerations.get(tabId) !== generation) return
        if (action === BROWSER_TAB_HOLD) postedHolds.delete(tabId)
        else postedHolds.add(tabId)
      })
  }
  const stopHoldSync = activity.subscribe(syncHolds)

  // The registration the server reads when a run starts: made once, now, so a
  // run started a moment or an hour later is offered the browser tools.
  function register(): Promise<boolean> {
    if (registration) return registration
    const attempt = (async () => {
      try {
        const available = await input.agent({ workspaceId, action: "list" })
        if (controller.signal.aborted || !available.ok) return false
        const response = await studioRequest(endpoint, {
          method: "POST",
          json: { action: "register", screenshotSupported: available.result?.screenshotSupported === true, clientId },
          signal: controller.signal,
          fetchImpl: input.fetch,
          parse: "none",
        })
        registered = response.ok && !controller.signal.aborted
        if (registered) { postedHolds.clear(); syncHolds() }
        return registered
      } catch {
        return false
      }
    })()
    registration = attempt
    // Cleared after it settles (never before this assignment), so a later run can try again.
    void attempt.finally(() => { if (registration === attempt) registration = null })
    return attempt
  }

  type Ask = "answered" | "failed" | "let-go"

  // One held ask, and the commands it brings back.
  async function askOnce(): Promise<Ask> {
    // Not registered (the desktop browser was not ready, or the server lost
    // the registration and answered 409): register again first.
    if (!registered && !(await register())) return controller.signal.aborted ? "let-go" : "failed"
    // The run may have ended while registering: then there is nothing to hold.
    if (!runActive || controller.signal.aborted) return "let-go"
    // A Stop under way has this connection: ask again once it has its answer.
    const clear = heldAsks.whenClear(controller.signal)
    if (clear) {
      await clear
      if (!runActive || controller.signal.aborted) return "let-go"
    }
    const held = new AbortController()
    const letGo = () => held.abort()
    heldAsk = held
    controller.signal.addEventListener("abort", letGo, { once: true })
    let unhold = () => {}
    let holding = false
    const askedAt = Date.now()
    let commands: EmbeddedBrowserCommand[]
    try {
      if (announced?.healthy()) {
        await announced.next(CODEVALANCHE_EMBEDDED_BROWSER_QUIET_MS, held.signal)
        if (held.signal.aborted) return "let-go"
      }
      holding = !announced?.healthy()
      if (holding) {
        letHeldAskGo = letGo
        unhold = heldAsks.hold(letGo)
      }
      // The broker can legitimately hold this GET for 25 s.
      const response = await studioRequest(
        `${endpoint}?clientId=${encodeURIComponent(clientId)}&waitMs=${holding ? waitMs : 0}`,
        { cache: "no-store", signal: held.signal, timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
          fetchImpl: input.fetch, parse: "none" },
      )
      if (held.signal.aborted) return "let-go"
      if (response.status === 409) {
        registered = false
        return "failed"
      }
      if (!response.ok) return "failed"
      commands = readEmbeddedBrowserCommands(await response.response.json())
    } catch {
      return held.signal.aborted ? "let-go" : "failed"
    } finally {
      heldAsk = null
      letHeldAskGo = null
      unhold()
      controller.signal.removeEventListener("abort", letGo)
    }
    for (const command of commands) {
      if (controller.signal.aborted || command.workspaceId !== workspaceId) break
      let result: CodevalancheBrowserToolResult
      let tabsOwner: string | undefined
      try {
        const startReply = await post({ action: "begin", commandId: command.id })
        if (!startReply.ok) continue
        if (!readBrowserAck(await startReply.json())) continue
        if (controller.signal.aborted) break
        const conversations = input.conversations?.()
        const conversationId = conversations && command.runId ? await conversations.of(command.runId) : undefined
        if (controller.signal.aborted) break
        const tabs = conversationId === null ? null : conversations?.tabsOf?.(conversationId ?? null) ?? null
        tabsOwner = tabs?.owner
        if (command.runId && conversationId !== null && command.request && command.request.action !== "list") {
          activity.start({ commandId: command.id, workspaceId, runId: command.runId, conversationId: conversationId ?? null,
            tabId: "tabId" in command.request && typeof command.request.tabId === "string" && tabs?.owns?.(command.request.tabId) === true ? command.request.tabId : null,
            actor: activity.actorForRun(command.runId) })
        }
        result = conversationId === null
          ? { ok: false, error: "embedded_browser_conversation_unknown" }
          : tabs && command.request
          ? await serveCodevalancheEmbeddedBrowserConversationCommand({
            agent: input.agent, workspaceId, request: command.request, tabs, tabEvents: input.tabEvents, signal: controller.signal,
            // A conversation that is not on screen browses hidden; the one on screen shows its page to the person.
            ...(conversationId !== undefined && conversationId !== conversations?.onScreen()
              ? { openPage: (url, options) => tabs.openHidden(url, options), hidden: true }
              : { openPage: input.openPage(), conversationId }),
          })
          : command.request?.action === "open"
          ? await openCodevalancheEmbeddedBrowserPage({
            agent: input.agent,
            workspaceId,
            url: command.request.url,
            openPage: input.openPage(),
            tabEvents: input.tabEvents,
            signal: controller.signal,
            conversationId,
          })
          : conversationId !== undefined && conversationId !== conversations?.onScreen()
            ? { ok: false, error: "embedded_browser_conversation_not_on_screen" }
            : await followCodevalancheEmbeddedBrowserTabMove({ agent: input.agent, workspaceId, request: command.request!,
              tabEvents: input.tabEvents, signal: controller.signal, act: () => input.agent(namedRequest(command.request!, workspaceId)) })
      } catch (error) {
        result = { ok: false, error: error instanceof Error ? error.message : "embedded_browser_action_failed" }
      }
      // Tab 6: where a click or a typing happened (the rect the page measured), the shell draws the
      // agent from an isolated world. The rect is the drawing's alone: the model's answer stays as it was.
      const measured = result.result?.target
      if (measured !== undefined) { const { target: _drawnOnly, ...rest } = result.result!; result = { ...result, result: rest } }
      if (result.ok && measured && typeof measured === "object" && command.request && (command.request.action === "click" || command.request.action === "type") && typeof command.request.tabId === "string") {
        const rect = measured as { x?: unknown; y?: unknown; width?: unknown; height?: unknown; frame?: unknown }
        const style = command.runId ? input.overlayStyle?.()?.(command.runId) ?? null : null
        if ([rect.x, rect.y, rect.width, rect.height].every(value => typeof value === "number" && Number.isFinite(value))) {
          void input.agent(namedRequest({ action: "overlay", tabId: command.request.tabId, kind: rect.frame === true ? "frame" : command.request.action,
            x: rect.x as number, y: rect.y as number, width: rect.width as number, height: rect.height as number, color: style?.color ?? "#168BFF", reducedMotion: reducedMotion(),
            ...(style?.label && rect.frame !== true ? { label: style.label.slice(0, 64) } : {}), ...(typeof result.result?.url === "string" ? { expectedUrl: result.result.url } : {}) }, workspaceId, tabsOwner)).catch(() => undefined)
        }
      }
      activity.finish(command.id, { success: result.ok, opened: command.request?.action === "open",
        tabId: typeof result.result?.tabId === "string" ? result.result.tabId : null })
      if (controller.signal.aborted) break
      // A command taken is always answered, even when the run ended meanwhile.
      await post({ action: "complete", commandId: command.id, response: result }).catch(() => undefined)
    }
    // One command per answer: ask again until there is none.
    if (!holding && commands.length > 0) announced?.again()
    // An empty answer long before the wait could end is not the server
    // holding: never turn that into a loop of instant asks.
    return holding && commands.length === 0 && Date.now() - askedAt < waitMs / 2 ? "failed" : "answered"
  }

  async function loop() {
    if (looping) return
    looping = true
    announced = input.announcements?.(() => letHeldAskGo?.()) ?? null
    try {
      while (runActive && !controller.signal.aborted) {
        let ask: Ask
        try {
          ask = await askOnce()
        } catch {
          ask = "failed"
        }
        if (!runActive || controller.signal.aborted) break
        // Answered, or let go by a run that ended and went live again: ask
        // again at once. Failed or refused: wait before the next ask.
        if (ask !== "failed") continue
        announced?.again()
        await new Promise<void>((resolve) => {
          wake = resolve
          timer = setTimeout(resolve, retryMs)
        })
        wake = null
        timer = null
      }
    } finally {
      announced?.close()
      announced = null
      looping = false
    }
  }

  void register()
  return {
    setRunActive(active) {
      if (controller.signal.aborted || active === runActive) return
      runActive = active
      if (active) {
        void loop()
        return
      }
      // The run ended: the held ask is let go, and no ask follows.
      heldAsk?.abort()
      if (timer) clearTimeout(timer)
      wake?.()
    },
    dispose() {
      if (controller.signal.aborted) return
      controller.abort()
      stopHoldSync()
      activity.stopWorkspace(workspaceId)
      runActive = false
      heldAsk?.abort()
      if (timer) clearTimeout(timer)
      wake?.()
      void input.fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "unregister", clientId }),
        keepalive: true,
      }).catch(() => undefined)
    },
  }
}

type ListedTab = { tabId: string; url: string; title?: unknown; visible?: unknown }

/**
 * Q10: `browser_open` on the person's side. Asks for the page on screen, waits
 * for the Browser panel to say which tab it put THIS request in, then for that
 * tab to be on screen on the page, and answers with it — the tab the agent's
 * snapshot/click/type then act on.
 *
 * C6: only the tab the panel names counts. A page on the same site counts
 * only inside that tab (a login redirect, a trailing path). A request nothing
 * took ends as `embedded_browser_open_timeout`, even when another tab already
 * shows the address. RETIRED HERE: answering with the first visible tab on the
 * same page — possibly one that was there before the request, or one a
 * second request was about to hide — and, once the wait was over, with any
 * visible tab on the same site.
 *
 * The wait reads the desktop browser's tab list when the panel names the tab
 * and again on each of that tab's own events (created, load started or
 * finished, shown), then once more at the deadline. RETIRED HERE: listing
 * every 250 ms for up to 15 s.
 */
export async function openCodevalancheEmbeddedBrowserPage(input: {
  agent: EmbeddedBrowserAgent
  workspaceId: string
  url: unknown
  openPage: CodevalancheEmbeddedBrowserOpenPage | undefined
  /** The desktop browser's tab events (`userBrowser.onUserBrowserEvent`). */
  tabEvents: CodevalancheEmbeddedBrowserTabEvents | undefined
  signal: AbortSignal
  timeoutMs?: number
  /** The run's conversation: only its tabs take the page. */
  conversationId?: string
  /** Owner, 12 Oct 2026: the conversation's owner, named on the reads; `hidden`: its tab is not on screen, and need not be. */
  owner?: string
  hidden?: boolean
  /** A visual proof waits for the document, not only allocation of a tab at its URL. */
  waitForLoad?: boolean
}): Promise<CodevalancheBrowserToolResult> {
  if (input.signal.aborted) return { ok: false, error: "embedded_browser_run_cancelled" }
  if (typeof input.url !== "string") return { ok: false, error: "browser_tool_url_invalid" }
  let target: URL
  try { target = new URL(input.url) } catch { return { ok: false, error: "browser_tool_url_invalid" } }
  if (target.protocol !== "http:" && target.protocol !== "https:") return { ok: false, error: "browser_tool_url_invalid" }
  if (!input.openPage) return { ok: false, error: "embedded_browser_open_unavailable" }
  const deadline = Date.now() + (input.timeoutMs ?? 15_000)
  // Listening before asking; the first read after the panel names the tab
  // covers any of its events that came before its name was known.
  let named: string | null = null
  const loaded = new Set<string>()
  let stale = true
  let nudge: (() => void) | null = null
  const stopListening = input.tabEvents?.((event) => {
    if (typeof event?.tabId === "string") {
      if (event.type === "loadStarted") loaded.delete(event.tabId)
      if (event.type === "loadFinished") loaded.add(event.tabId)
    }
    if (named === null || event?.tabId !== named) return
    stale = true
    nudge?.()
  }) ?? (() => undefined)
  try {
    const served = await input.openPage(target.href, { signal: input.signal, timeoutMs: Math.max(0, deadline - Date.now()),
      ...(input.conversationId ? { conversationId: input.conversationId } : {}) })
      .catch(() => null)
    if (input.signal.aborted) return { ok: false, error: "embedded_browser_run_cancelled" }
    if (!served || typeof served.tabId !== "string") return { ok: false, error: "embedded_browser_open_timeout" }
    named = served.tabId
    let last = false
    while (!input.signal.aborted) {
      if (stale || last) {
        stale = false
        const listing = await input.agent({ workspaceId: input.workspaceId, action: "list", ...(input.owner ? { owner: input.owner } : {}) }).catch(() => null)
        const tabs = listing?.ok && Array.isArray(listing.result?.tabs) ? listing.result.tabs as ListedTab[] : []
        const tab = tabs.find((candidate) => candidate?.tabId === named)
        if (tab && (input.hidden === true || tab.visible === true) && typeof tab.url === "string") {
          const opened = parseUrl(tab.url)
          // The page itself, or a page of its site inside the same tab.
          if (opened && opened.origin === target.origin && (!input.waitForLoad || loaded.has(named))) return openedResult(tab)
        }
        if (last) break
        // An event that came while the list was being read asks for another read.
        if (stale) continue
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        last = true
        continue
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          input.signal.removeEventListener("abort", done)
          nudge = null
          resolve()
        }
        const timer = setTimeout(done, remaining)
        nudge = done
        input.signal.addEventListener("abort", done, { once: true })
      })
    }
    if (input.signal.aborted) return { ok: false, error: "embedded_browser_run_cancelled" }
    return { ok: false, error: "embedded_browser_open_timeout" }
  } finally {
    stopListening()
  }
}

/**
 * Owner, 12 Oct 2026: one command of a run, in its own conversation's tabs.
 * Every read and action names the conversation's owner, so the desktop
 * browser shows it that conversation's tabs only, hidden ones included, and
 * never another's (an owner in the command itself is never used). A tab the
 * conversation let go is re-opened, hidden, at its address before the run
 * acts on it, and the list shows it too: a run never fails because its tab
 * was let go.
 */
export async function serveCodevalancheEmbeddedBrowserConversationCommand(input: {
  agent: EmbeddedBrowserAgent
  workspaceId: string
  request: CodevalancheBrowserAction
  tabs: CodevalancheEmbeddedBrowserConversationTabs
  openPage: CodevalancheEmbeddedBrowserOpenPage | undefined
  tabEvents: CodevalancheEmbeddedBrowserTabEvents | undefined
  signal: AbortSignal
  conversationId?: string
  hidden?: boolean
}): Promise<CodevalancheBrowserToolResult> {
  const { request, tabs, signal } = input
  if (signal.aborted) return { ok: false, error: "embedded_browser_run_cancelled" }
  const ask = () => signal.aborted
    ? Promise.resolve<CodevalancheBrowserToolResult>({ ok: false, error: "embedded_browser_run_cancelled" })
    : input.agent(namedRequest(request, input.workspaceId, tabs.owner))
  if (request.action === "open") {
    const again = await reloadCodevalancheEmbeddedBrowserOpenTab({ agent: input.agent, workspaceId: input.workspaceId, url: request.url,
      owner: tabs.owner, hidden: input.hidden === true, tabEvents: input.tabEvents, signal })
    if (again) return again
    return openCodevalancheEmbeddedBrowserPage({ agent: input.agent, workspaceId: input.workspaceId, url: request.url, openPage: input.openPage,
      tabEvents: input.tabEvents, signal, owner: tabs.owner, ...(input.hidden ? { hidden: true } : {}),
      ...(input.conversationId ? { conversationId: input.conversationId } : {}) })
  }
  if (request.action === "list") {
    const listing = await ask()
    if (!listing.ok) return listing
    const live = Array.isArray(listing.result?.tabs) ? listing.result.tabs as ListedTab[] : []
    const liveIds = new Set(live.map((tab) => tab?.tabId))
    const letGo = tabs.letGo().filter((tab) => !liveIds.has(tab.tabId)).map((tab) => ({ tabId: tab.tabId, url: tab.url, visible: false }))
    return { ...listing, result: { ...listing.result, tabs: [...live, ...letGo] } }
  }
  const tabId = typeof request.tabId === "string" ? request.tabId : ""
  await tabs.ensureLive(tabId, { signal })
  return followCodevalancheEmbeddedBrowserTabMove({ agent: input.agent, workspaceId: input.workspaceId, owner: tabs.owner, request,
    tabEvents: input.tabEvents, signal, act: async () => {
      const answer = await ask()
      // Let go between the check and the action: re-opened, then acted on once more.
      if (!answer.ok && answer.error === "user_browser_tab_not_found" && !signal.aborted && await tabs.ensureLive(tabId, { signal })) return ask()
      return answer
    } })
}

/** One spelling per page: the fragment does not make another page. */
function samePage(left: string, right: URL): boolean {
  const parsed = parseUrl(left)
  if (!parsed) return false
  parsed.hash = ""
  const target = new URL(right.href)
  target.hash = ""
  return parsed.href === target.href
}

/**
 * Owner incident 12 Nov 2026 ("Fonctionnaient"): every `browser_open` of the
 * same preview opened one more tab. When one of the conversation's own live
 * tabs already shows that page (the one on screen, for the conversation on
 * screen), the page is loaded again in that tab, so the agent sees fresh
 * content and the tabs do not pile up. The answer says `reused: true`.
 * Null: no such tab, open a new one as before.
 */
async function reloadCodevalancheEmbeddedBrowserOpenTab(input: {
  agent: EmbeddedBrowserAgent
  workspaceId: string
  url: unknown
  owner: string
  hidden: boolean
  tabEvents: CodevalancheEmbeddedBrowserTabEvents | undefined
  signal: AbortSignal
}): Promise<CodevalancheBrowserToolResult | null> {
  const target = typeof input.url === "string" ? parseUrl(input.url) : null
  if (!target || (target.protocol !== "http:" && target.protocol !== "https:") || input.signal.aborted) return null
  const listing = await input.agent({ workspaceId: input.workspaceId, action: "list", owner: input.owner }).catch(() => null)
  if (input.signal.aborted) return { ok: false, error: "embedded_browser_run_cancelled" }
  const live = listing?.ok && Array.isArray(listing.result?.tabs) ? listing.result.tabs as ListedTab[] : []
  const tab = live.find((candidate) => typeof candidate?.tabId === "string" && typeof candidate.url === "string"
    && (input.hidden || candidate.visible === true) && samePage(candidate.url, target))
  if (!tab) return null
  const request: CodevalancheBrowserAction = { action: "navigate", tabId: tab.tabId, url: target.href, expectedUrl: tab.url }
  const answer = await followCodevalancheEmbeddedBrowserTabMove({ agent: input.agent, workspaceId: input.workspaceId, owner: input.owner,
    request, tabEvents: input.tabEvents, signal: input.signal, act: () => input.agent(namedRequest(request, input.workspaceId, input.owner)) })
  // The tab was closed or moved meanwhile: a new tab, as before.
  if (!answer.ok && answer.error !== "embedded_browser_run_cancelled") return null
  return answer.ok ? { ...answer, result: { ...answer.result, reused: true } } : answer
}

/** #165: what tells a navigation or a history step that its tab got there. */
const TAB_MOVE_ARRIVALS: ReadonlySet<unknown> = new Set(["loadFinished", "sameDocumentNavigation"])
/** How long `navigate` and `history` wait for the tab to get there before they answer anyway. */
const CODEVALANCHE_EMBEDDED_BROWSER_TAB_MOVE_WAIT_MS = 10_000

/**
 * #165: `navigate` and `history` on the person's side. The desktop browser
 * starts the move and answers at once (`moved: false` when history has nothing
 * that way); this waits for the tab to get there — its next page load, or a
 * move inside the same document — and answers with the address the tab shows
 * then, read from the same list the run reads. `loaded: false` says the page
 * had not finished within the wait. Every other action is `act` as it is.
 */
export async function followCodevalancheEmbeddedBrowserTabMove(input: {
  agent: EmbeddedBrowserAgent
  workspaceId: string
  request: CodevalancheBrowserAction
  act: () => Promise<CodevalancheBrowserToolResult>
  tabEvents: CodevalancheEmbeddedBrowserTabEvents | undefined
  signal: AbortSignal
  /** The conversation's owner, named on the list read; absent for the tabs on screen. */
  owner?: string
  timeoutMs?: number
}): Promise<CodevalancheBrowserToolResult> {
  const { request, signal } = input
  if (signal.aborted) return { ok: false, error: "embedded_browser_run_cancelled" }
  if (request.action !== "navigate" && request.action !== "history") return input.act()
  const tabId = typeof request.tabId === "string" ? request.tabId : ""
  let arrived = false
  let nudge: (() => void) | null = null
  // Listening before acting: a move inside the same document can be reported before the action answers.
  const stopListening = input.tabEvents?.((event) => {
    if (event?.tabId !== tabId || !TAB_MOVE_ARRIVALS.has(event.type)) return
    arrived = true
    nudge?.()
  }) ?? (() => undefined)
  try {
    const answer = await input.act()
    if (!answer.ok) return answer
    const moved = answer.result?.moved !== false
    if (moved && !arrived && input.tabEvents && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          signal.removeEventListener("abort", done)
          nudge = null
          resolve()
        }
        const timer = setTimeout(done, input.timeoutMs ?? CODEVALANCHE_EMBEDDED_BROWSER_TAB_MOVE_WAIT_MS)
        nudge = done
        signal.addEventListener("abort", done, { once: true })
      })
    }
    if (signal.aborted) return { ok: false, error: "embedded_browser_run_cancelled" }
    const listing = await input.agent({ workspaceId: input.workspaceId, action: "list", ...(input.owner ? { owner: input.owner } : {}) }).catch(() => null)
    const tabs = listing?.ok && Array.isArray(listing.result?.tabs) ? listing.result.tabs as ListedTab[] : []
    const tab = tabs.find((candidate) => candidate?.tabId === tabId)
    if (!tab || typeof tab.url !== "string") return { ok: false, error: "embedded_browser_site_unavailable" }
    return { ok: true, result: { ...openedResult(tab).result, moved, ...(moved ? { loaded: arrived } : {}) } }
  } finally {
    stopListening()
  }
}

/** The request the desktop browser gets: the owner is the Studio's to name, never the command's. */
function namedRequest(request: CodevalancheBrowserAction, workspaceId: string, owner?: string): CodevalancheBrowserAction & { workspaceId: string; owner?: string } {
  const named: CodevalancheBrowserAction & { workspaceId: string; owner?: string } = { ...request, workspaceId }
  delete named.owner
  return owner ? { ...named, owner } : named
}

/** Subscribes to the desktop browser's tab events; only `tabId` and `type` are read. Returns the unsubscribe. */
export type CodevalancheEmbeddedBrowserTabEvents = (listener: (event: { tabId?: unknown; type?: unknown }) => void) => () => void

function openedResult(tab: ListedTab): CodevalancheBrowserToolResult {
  return { ok: true, result: { tabId: tab.tabId, url: tab.url, ...(typeof tab.title === "string" ? { title: tab.title } : {}) } }
}

function parseUrl(value: string): URL | null {
  try { return new URL(value) } catch { return null }
}
