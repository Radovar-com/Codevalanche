import assert from "node:assert/strict"
import test from "node:test"
import { resolveWorkspaceConversationReportEntryWindow } from "../../lib/codevalanche/workspace/workspaceConversationEntryBound.ts"

const moduleUrl = new URL("../../app/studio/_components/boot/loadCodevalancheStudioBootstrap.ts", import.meta.url)
const bootstrapModule = await import(moduleUrl.href)
const load = bootstrapModule.loadCodevalancheStudioBootstrap
const at = "2026-10-27T12:00:00.000Z"
const subject = { tenantId: "tenant-a", userId: "user-a" }
const workspace = (id: string, extra = {}) => ({ id, name: id, slug: id, templateId: "nextjs-starter", brief: "Build a useful site", rootDir: `/projects/${id}`, ...extra })
const conversation = (id: string, archived = false) => ({ id, workspaceId: "two", title: id, archived })
const report = {
  workspaceId: "two", workspaceName: "two", templateId: "nextjs-starter", readinessStatus: "ready",
  entries: [{ id: "answer", kind: "agent", body: "Existing answer", createdAt: at }], entryTotal: 101, entryLimit: 80, entriesTruncated: true,
  promptPresets: [{ id: "canonical", label: "Canonical preset", prompt: "Use the server's preset", intent: "polish" }], generatedAt: at,
}
const slice = (id: string, workspaceId = "two") => ({ selectedConversationId: id, selectedConversationArchived: id === "archived", conversationReport: { ...report, workspaceId, workspaceName: workspaceId }, agentLoopHistory: [{ id: "new" }, { id: "old" }], startProvenance: null })

function api(input: { workspaces?: unknown[]; conversations?: unknown[]; recovery?: unknown; manifest?: unknown; overrides?: Record<string, unknown> } = {}) {
  const requests: Array<{ url: string; init: RequestInit }> = []
  const fetcher = async (url: string, init: RequestInit = {}) => {
    requests.push({ url, init })
    const parsed = new URL(url, "http://localhost")
    let body: unknown
    if (input.overrides && url in input.overrides) body = input.overrides[url]
    else if (parsed.pathname === "/api/codevalanche/auth/session") body = { ok: true, session: subject }
    else if (parsed.pathname === "/api/codevalanche/workspaces") body = { ok: true, workspaces: input.workspaces ?? [workspace("one"), workspace("two")] }
    else if (parsed.pathname === "/api/codevalanche-desktop/session-recovery") body = input.recovery ?? { ok: true, configured: true, plan: { session: { project: { workspaceId: "two" }, conversationId: "last" } } }
    else if (parsed.pathname.endsWith("/conversations")) body = { ok: true, conversations: input.conversations ?? [conversation("live"), conversation("last"), conversation("archived", true)] }
    else if (parsed.pathname.endsWith("/conversation")) body = { ok: true, slice: slice(parsed.searchParams.get("conversationId")!, parsed.pathname.split("/").at(-2)), revision: "r1", page: { total: 101, returned: 1 } }
    else body = { ok: true, workspace: input.manifest ?? workspace(parsed.pathname.split("/").at(-1)!), tree: [{ path: "app/page.tsx" }], studioModelPreference: { modelId: "canonical-model", reasoningEffort: "high" } }
    if (body instanceof Response) return body
    return Response.json(body)
  }
  return { requests, fetcher }
}
async function open(search: string, fixture = api(), extra = {}) {
  assert.equal(typeof load, "function", "the static Studio must provide a browser API bootstrap")
  return { result: await load({ searchParams: new URLSearchParams(search), fetcher: fixture.fetcher, now: () => at, ...extra }), requests: fixture.requests }
}
function ready(result: any) {
  assert.equal(result.kind, "ready")
  return result.props
}

test("Astra129 restores the durable route before publishing any selected workspace", async () => {
  const { result, requests } = await open("")
  const props = ready(result)
  assert.equal(props.selected.workspace.id, "two")
  assert.equal(props.selected.selectedConversationId, "last")
  assert.deepEqual(props.composerDraftStorageSubject, subject)
  assert.deepEqual(props.selected.agentLoopHistory, [{ id: "new" }, { id: "old" }])
  assert.deepEqual(props.selected.conversationReport, report)
  assert.equal(props.selected.studioModelPreference.modelId, "canonical-model")
  assert.equal(requests.some(({ url }) => url === "/api/codevalanche/workspaces/one"), false)
  assert.ok(requests.every(({ init }) => init.method === "GET" && init.cache === "no-store" && init.credentials === "same-origin"))
})

test("Astra129 explicit workspace and conversation win and preserve URL options", async () => {
  const { result, requests } = await open("workspaceId=two&conversationId=live&tab=code&path=src%2Fa+b.ts&project=project-a&spec=spec-a&projectScoped=1")
  const props = ready(result)
  assert.equal(props.selected.selectedConversationId, "live")
  assert.equal(props.initialTab, "code")
  assert.equal(props.initialTabRequested, true)
  assert.deepEqual(props.projectContext, { projectId: "project-a", specId: "spec-a" })
  assert.equal(props.initialProjectScopedDraft, true)
  assert.equal(props.selected.filesRequestUrl, "/api/codevalanche/workspaces/two/studio-files?path=src%2Fa%20b.ts")
  assert.equal(props.selected.selectedPathRequested, true)
  assert.equal(props.selected.selectedPath, null)
  assert.deepEqual(props.selected.tree, [])
  assert.equal(requests.some(({ url }) => url.includes("session-recovery")), false)
  assert.ok(requests.some(({ url }) => url === "/api/codevalanche/workspaces/two/conversation?slice=1&conversationId=live&limit=80"))
})

test("SPEC-BARA-STANGA: an agent card's View changes opens its conversation with the Changes pane (tab=changes)", async () => {
  const { result } = await open("workspaceId=two&conversationId=live&tab=changes")
  const props = ready(result)
  assert.equal(props.selected.selectedConversationId, "live")
  assert.equal(props.initialTab, "changes")
  assert.equal(props.initialTabRequested, true)
})

test("Astra129 explicit workspace without a conversation cannot borrow the restored conversation", async () => {
  const { result } = await open("workspaceId=two")
  assert.equal(ready(result).selected.selectedConversationId, "live")
})

test("Astra129 conversation-only deep link wins within the restored workspace", async () => {
  const { result } = await open("conversationId=live")
  assert.equal(ready(result).selected.workspace.id, "two")
  assert.equal(ready(result).selected.selectedConversationId, "live")
})

test("Astra129 archived deep links remain readable and fallback skips archived rows", async () => {
  const props = ready((await open("workspaceId=two&conversationId=archived")).result)
  assert.equal(props.selected.selectedConversationArchived, true)
  assert.deepEqual(props.selected.conversationSummaries.map((entry: any) => entry.id), ["live", "last", "archived"])
  const fallback = ready((await open("workspaceId=two", api({ conversations: [conversation("archived", true), conversation("live")] }))).result)
  assert.equal(fallback.selected.selectedConversationId, "live")
  assert.deepEqual(fallback.selected.conversationSummaries.map((entry: any) => entry.id), ["live"])
})

test("Astra129 missing explicit routes retain their identity instead of restoring another project", async () => {
  assert.deepEqual(ready((await open("workspaceId=deleted")).result).missingIdentity, { kind: "workspace", id: "deleted" })
  assert.deepEqual(ready((await open("workspaceId=two&conversationId=deleted")).result).missingIdentity, { kind: "conversation", id: "deleted" })
  const gone = api({ overrides: { "/api/codevalanche/workspaces/two": Response.json({ ok: false, error: "not found" }, { status: 404 }) } })
  assert.deepEqual(ready((await open("workspaceId=two", gone)).result).missingIdentity, { kind: "workspace", id: "two" })
})

const restoredTranscriptUrl = "/api/codevalanche/workspaces/two/conversation?slice=1&conversationId=last&limit=80"

test("a restored transcript keeps an unclaimed native route as a read failure", async () => {
  const missing = api({ overrides: {
    [restoredTranscriptUrl]: Response.json({ ok: false, error: "Conversation not found." }, { status: 404 }),
  } })
  assert.deepEqual(ready((await open("", missing, { subject })).result).missingIdentity, { kind: "conversation", id: "last" })

  const unclaimed = api({ overrides: {
    [restoredTranscriptUrl]: new Response("native_route_not_found", {
      status: 404, headers: { "content-type": "text/plain; charset=utf-8" },
    }),
  } })
  await assert.rejects(() => open("", unclaimed, { subject }), {
    status: 404, message: "studio_read_response_invalid",
  })
})

test("a restored transcript keeps HTML and owner refusals as read failures", async () => {
  const unavailable = api({ overrides: {
    [restoredTranscriptUrl]: Response.json({ ok: false, error: "native_route_unavailable", reason: "fn4_owner_missing" }, { status: 503 }),
  } })
  await assert.rejects(() => open("", unavailable, { subject }), {
    status: 503, message: "native_route_unavailable", detail: "fn4_owner_missing",
  })

  const document = api({ overrides: {
    [restoredTranscriptUrl]: new Response("<!doctype html><title>Studio</title>", {
      status: 404, headers: { "content-type": "text/html; charset=utf-8" },
    }),
  } })
  await assert.rejects(() => open("", document, { subject }), {
    status: 404, message: "studio_read_response_invalid",
  })
})

test("Astra129 an unavailable restored workspace stays missing rather than selecting unrelated work", async () => {
  const recovery = { ok: true, configured: true, plan: { session: { project: { workspaceId: "deleted" }, conversationId: "deleted" } } }
  assert.deepEqual(ready((await open("", api({ recovery }))).result).missingIdentity, { kind: "workspace", id: "deleted" })
  const props = ready((await open("", api({ recovery, workspaces: [] }))).result)
  assert.equal(props.selected, null)
  assert.deepEqual(props.workspaces, [])
})

test("Astra129 draft keeps canonical presets and history without leaking persisted transcript entries", async () => {
  const props = ready((await open("workspaceId=two&conversationId=draft-new", api({ conversations: [] }))).result)
  assert.equal(props.selected.selectedConversationId, "draft-new")
  assert.equal(props.selected.projectHasConversations, false)
  assert.deepEqual(props.selected.conversationReport, { workspaceId: "two", workspaceName: "two", templateId: "nextjs-starter", readinessStatus: "warn", entries: [], promptPresets: report.promptPresets, generatedAt: at })
  assert.deepEqual(props.selected.agentLoopHistory, [{ id: "new" }, { id: "old" }])
  assert.equal(props.selected.startProvenance.intent, "Build a useful site")
  assert.deepEqual(props.selected.startProvenance.sources.map((source: any) => source.kind), ["prompt"])
})

test("Astra129 project context binds a workspace when no durable route exists and Tasks is not a project fallback", async () => {
  const fixture = api({ workspaces: [workspace("tasks", { slug: "tasks", name: "Tasks" }), workspace("one"), workspace("two", { projectContextId: "bound" })], recovery: { ok: true, configured: false } })
  const props = ready((await open("project=+bound+&spec=+spec+", fixture)).result)
  assert.equal(props.selected.workspace.id, "two")
  assert.deepEqual(props.projectContext, { projectId: "bound", specId: "spec" })
  const tasks = ready((await open("", api({ workspaces: [workspace("tasks", { slug: "codevalanche-tasks", name: "Tasks" })], recovery: { ok: true, configured: false } }))).result)
  assert.equal(tasks.selected, null)
})

test("Astra129 unsupported tabs and absent recovery differ from an unread recovery document", async () => {
  const fixture = api()
  assert.deepEqual((await open("tab=unknown", fixture)).result, { kind: "not-found" })
  assert.deepEqual(fixture.requests, [])
  await assert.rejects(() => open("", api({ recovery: Response.json({ ok: false }, { status: 500 }) })), { status: 500 })
  const own = { ...conversation("live"), workspaceId: "one" }
  const props = ready((await open("", api({ recovery: Response.json({ ok: false }, { status: 404 }), conversations: [own] }))).result)
  assert.equal(props.selected.workspace.id, "one")
})

test("Astra129 cancellation after a response stops subsequent dependent reads", async () => {
  const controller = new AbortController()
  const fixture = api()
  const fetcher = async (url: string, init: RequestInit) => {
    const response = await fixture.fetcher(url, init)
    controller.abort()
    return response
  }
  await assert.rejects(() => open("workspaceId=two", { ...fixture, fetcher }, { signal: controller.signal }), { name: "AbortError" })
  assert.equal(fixture.requests.length, 1)
})

test("Astra129 authorized shared subject reuses the session authority and reads only GET endpoints", async () => {
  const { result, requests } = await open("workspaceId=two", api(), { subject })
  assert.deepEqual(ready(result).composerDraftStorageSubject, subject)
  assert.equal(requests.some(({ url }) => url.includes("/auth/session")), false)
  assert.equal(requests.some(({ url }) => /studio-panels|studio-files|messages|chat|run/.test(url)), false)
})

test("Astra129 mounted live conversation navigation stays with the existing conversation resource cache", async () => {
  const module = await import(new URL("../../app/studio/_components/boot/codevalancheStudioBootstrapRoute.ts", import.meta.url).href)
  const canUseMountedRoute = module.canCodevalancheStudioUseMountedConversationRoute
  assert.equal(typeof canUseMountedRoute, "function", "the static route must preserve existing live conversation navigation")
  const selected = ready((await open("workspaceId=two&conversationId=live")).result).selected
  const check = (search: string, loadedSearch = "workspaceId=two&conversationId=live") => canUseMountedRoute({ search, loadedSearch, selected })
  assert.equal(check("workspaceId=two&conversationId=last"), true)
  assert.equal(check("workspaceId=two&conversationId=live"), true)
  assert.equal(check("workspaceId=two&conversationId=last", "conversationId=live"), true)
  assert.equal(check("workspaceId=other&conversationId=last"), false)
  assert.equal(check("workspaceId=two&conversationId=archived"), false)
  assert.equal(check("workspaceId=two&conversationId=deleted"), false)
  assert.equal(check("workspaceId=two&conversationId=draft-new"), false)
  assert.equal(check("workspaceId=two"), false)
  assert.equal(check("workspaceId=two&conversationId=last&path=index.ts"), false)
  assert.equal(check("workspaceId=two&conversationId=last&tab=code"), false)
  assert.equal(check("workspaceId=two&conversationId=last&project=other"), false)
})

test("Astra129 pending conversation materialization retains its workspace shell until validated API props arrive", async () => {
  const module = await import(new URL("../../app/studio/_components/boot/codevalancheStudioBootstrapRoute.ts", import.meta.url).href)
  const canKeepWorkspace = module.canCodevalancheStudioKeepMountedWorkspaceRoute
  assert.equal(typeof canKeepWorkspace, "function", "draft creation must retain its mounted run owner")
  const selected = ready((await open("workspaceId=two&conversationId=draft-new")).result).selected
  const check = (search: string) => canKeepWorkspace({ loadedSearch: "workspaceId=two&conversationId=draft-new", search, selected })
  assert.equal(check("workspaceId=two&conversationId=cwc-new"), true)
  assert.equal(check("workspaceId=two&conversationId=archived"), true)
  assert.equal(check("workspaceId=other&conversationId=cwc-new"), false)
  assert.equal(check("workspaceId=two&conversationId=cwc-new&tab=code"), true)
  assert.equal(check("workspaceId=two&conversationId=cwc-new&path=src%2Fmain.ts&tab=code"), true)
  assert.equal(check("workspaceId=two&conversationId=cwc-new&project=other"), true)
  assert.equal(check(""), true)
  assert.equal(check("project=other"), false)
  assert.equal(module.canCodevalancheStudioUseMountedConversationRoute({ loadedSearch: "workspaceId=two&conversationId=draft-new", search: "workspaceId=two&conversationId=cwc-new", selected }), false)
  assert.equal(module.canCodevalancheStudioUseMountedConversationRoute({ loadedSearch: "workspaceId=two&conversationId=live", search: "conversationId=live", selected }), false)
})

test("Astra129 real slice pagination metadata is restored to the exact SSR first report contract", async () => {
  // This is the actual pure window authority called by the SSR report builder.
  // A slice deliberately reports its extent in page rather than these fields.
  assert.deepEqual(resolveWorkspaceConversationReportEntryWindow(101), { start: 21, end: 101, entryLimit: 80, truncated: true })
  assert.deepEqual(resolveWorkspaceConversationReportEntryWindow(101, { entryPage: { limit: 80 } }), { start: 21, end: 101, entryLimit: null, truncated: false })
  const entries = Array.from({ length: 80 }, (_, index) => ({ id: `entry-${index + 21}`, kind: "agent", body: `Answer ${index + 21}`, createdAt: at }))
  const pagedReport = { ...report, entries, entryTotal: 101, entryLimit: null, entriesTruncated: false }
  const fixture = api({ overrides: {
    "/api/codevalanche/workspaces/two/conversation?slice=1&conversationId=live&limit=80": {
      ok: true,
      slice: { ...slice("live"), conversationReport: pagedReport },
      revision: "real-slice-r1",
      page: { total: 101, returned: 80, olderRemaining: 21, limit: 80, anchor: "offset", oldestEntryId: "entry-21", oldestEntryCreatedAt: at, revisionChanged: false },
    },
  } })
  const props = ready((await open("workspaceId=two&conversationId=live", fixture)).result)
  assert.deepEqual(props.selected.conversationReport, { ...pagedReport, entryLimit: 80, entriesTruncated: true })
  assert.deepEqual(props.selected.conversationReport.entries, entries, "the same newest eighty entries remain available to the existing history owner")
  assert.equal(props.selected.conversationReport.entryTotal, 101, "older history remains discoverable")
})
