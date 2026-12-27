/**
 * The browser probe for `useStudioConversationHistory` (review finding 3).
 *
 * Mounted by `tests/chat/codevalanche-studio-async-conversation-isolation.test.mts`
 * inside the bundled Chromium, against the REAL loader and the REAL
 * `studioConversationResource` merge. It stands in for the shell: it holds the
 * payload the studio document put on screen (its newest page), merges each page
 * the loader hands it, and exposes the switches the test needs — a recording
 * fetch that can fail every request or hold every request, a conversation
 * switch that replaces the payload the way the shell does, and the reader's
 * climb to the start of the transcript (`requestOlder`), which since history
 * became on demand (9 Oct 2026) is the only thing that reads an older page.
 *
 * It is a plain `.js` fixture rather than a string inside the test so the probe
 * can be read and edited as code.
 */
const React = require("react")
const { createRoot } = require("react-dom/client")
const { useStudioConversationHistory } = require("history")
const { mergeStudioConversationHistoryPage } = require("./studioConversationResource.ts")

const THREADS = {
  cwc_a: Array.from({ length: 6 }, (_, index) => ({ id: "a" + index, kind: "user", body: "a" + index, createdAt: "2026-09-12T00:00:0" + index + "Z" })),
  cwc_b: Array.from({ length: 4 }, (_, index) => ({ id: "b" + index, kind: "user", body: "b" + index, createdAt: "2026-09-12T01:00:0" + index + "Z" })),
}
const PAGE_SIZE = 2

globalThis.conversationHistoryRequests = []
globalThis.conversationHistoryPages = []
let failAll = false
let gated = false
const held = []

function sliceOf(conversationId, entries, total) {
  return {
    selectedConversationId: conversationId,
    selectedConversationArchived: false,
    conversationReport: { workspaceId: "cws_a", entries, entryTotal: total },
    agentLoopHistory: [],
    sourceDecisionDiagnostics: [],
    startProvenance: null,
  }
}

/** What the studio document, or the first slice a switch read, already shows. */
function basePayload(conversationId) {
  const thread = THREADS[conversationId]
  return Object.assign(
    {
      workspace: { id: "cws_a", name: "A", rootDir: "C:/a" },
      selectedPathRequested: false,
    },
    sliceOf(conversationId, thread.slice(thread.length - PAGE_SIZE), thread.length),
  )
}

const fetchImpl = async (url, init) => {
  const params = new URL(url, "http://studio.invalid").searchParams
  const conversationId = params.get("conversationId")
  const limit = Number(params.get("limit"))
  const before = Number(params.get("before") || 0)
  globalThis.conversationHistoryRequests.push({ conversationId, limit, before })
  if (gated) await new Promise((resolve) => { held.push(resolve) })
  if (init && init.signal && init.signal.aborted) throw new DOMException("aborted", "AbortError")
  if (failAll) {
    return new Response(JSON.stringify({ ok: false, error: "history page unavailable" }), {
      status: 500,
      headers: { "content-type": "application/json" },
    })
  }
  const thread = THREADS[conversationId]
  const end = thread.length - before
  const start = Math.max(0, end - limit)
  return new Response(JSON.stringify({
    ok: true,
    revision: "rev-" + conversationId,
    slice: sliceOf(conversationId, thread.slice(start, end), thread.length),
    page: { total: thread.length, returned: end - start, olderRemaining: start, limit },
  }), { status: 200, headers: { "content-type": "application/json" } })
}

function Probe() {
  const [state, setState] = React.useState(() => ({ id: "cwc_a", payload: basePayload("cwc_a") }))
  const onPage = React.useCallback((answer) => {
    globalThis.conversationHistoryPages.push({
      conversationId: answer.conversationId,
      revision: answer.revision,
      entries: answer.slice.conversationReport.entries.map((entry) => entry.id),
    })
    setState((current) => {
      const merged = mergeStudioConversationHistoryPage(current.payload, {
        workspaceId: answer.workspaceId,
        conversationId: answer.conversationId,
        slice: answer.slice,
      })
      return merged && merged !== current.payload ? { id: current.id, payload: merged } : current
    })
  }, [])
  const load = useStudioConversationHistory({
    workspaceId: state.payload.workspace.id,
    conversationId: state.id,
    entriesShown: state.payload.conversationReport.entries.length,
    entryTotal: state.payload.conversationReport.entryTotal,
    onPage,
    pageSize: PAGE_SIZE,
    fetchImpl,
  })
  globalThis.conversationHistoryHarness = {
    read: () => ({
      status: load.status,
      olderRemaining: load.olderRemaining,
      entries: state.payload.conversationReport.entries.map((entry) => entry.id),
      conversationId: state.id,
      requests: globalThis.conversationHistoryRequests,
      pages: globalThis.conversationHistoryPages,
    }),
    retry: () => load.retry(),
    // History on demand (9 Oct 2026): what the transcript's scroll owner calls
    // when the reader climbs to the start of what is on screen.
    requestOlder: () => load.requestOlder(),
    switchTo: (id) => setState({ id, payload: basePayload(id) }),
    failAll: (value) => { failAll = value },
    gate: (value) => { gated = value },
    releaseAll: () => { held.splice(0).forEach((resolve) => resolve()) },
    unmount: () => root.unmount(),
  }
  return React.createElement("div", {
    "data-probe": "true",
    "data-status": load.status,
    "data-conversation": state.id,
    "data-entries": String(state.payload.conversationReport.entries.length),
  })
}

const root = createRoot(document.getElementById("root"))
globalThis.mountConversationHistoryProbe = (options) => {
  failAll = Boolean(options && options.failAll)
  gated = Boolean(options && options.gated)
  root.render(React.createElement(Probe))
}
