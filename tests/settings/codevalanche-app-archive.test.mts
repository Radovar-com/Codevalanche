import assert from "node:assert/strict"
import test from "node:test"

import {
  loadCodevalancheAppArchive,
  projectCodevalancheAppArchiveSources,
  unarchiveCodevalancheAppArchiveEntry,
  unarchiveCodevalancheAppArchiveEntries,
  deleteCodevalancheAppArchiveEntries,
} from "../../app/studio/settings/_components/codevalancheAppArchiveModel.ts"
import { sortSidebarConversationEntries } from "../../app/studio/_components/codevalancheStudioSidebarOrganizerModel.ts"
import {
  buildCodevalancheAppArchiveRows,
  buildCodevalancheAppArchiveUnarchivePlan,
} from "../../app/studio/settings/_components/codevalancheAppArchiveGroupingModel.ts"

const workspaces = [
  { id: "ws-a", name: "Alpha", rootDir: "C:/projects/alpha" },
  { id: "ws-b", name: "Beta", rootDir: "C:/projects/beta" },
] as never

test("permanent archive deletion sends a project scope and preserves failed refs including transport refusal", async () => {
  const refs = [{ workspaceId: "ws-a", conversationId: "a" }, { workspaceId: "ws-a", conversationId: "b" }]
  const result = await deleteCodevalancheAppArchiveEntries("ws-a", refs, (async (_url, init) => {
    assert.equal(init?.method, "DELETE")
    assert.deepEqual(JSON.parse(init!.body as string), { projectId: "ws-a", conversationIds: refs })
    return Response.json({ ok: true, deleted: [refs[0], { workspaceId: "ws-b", conversationId: "unrequested" }] })
  }) as typeof fetch)
  assert.deepEqual(result, { deleted: [refs[0]], failed: [refs[1]] })
  assert.deepEqual(await deleteCodevalancheAppArchiveEntries("ws-a", refs, (async () => { throw new Error("offline") }) as typeof fetch), { deleted: [], failed: refs })
})

// Owner, 11 Oct 2026: every archived row is deletable; "protected" is no longer
// a reason the client keeps (it read the retired "General stays" rule).
test("a refused deletion keeps the server's reason for exactly the requested rows", async () => {
  const refs = [{ workspaceId: "ws-a", conversationId: "changed" }, { workspaceId: "ws-a", conversationId: "busy" }, { workspaceId: "ws-a", conversationId: "odd" }, { workspaceId: "ws-a", conversationId: "default" }]
  const result = await deleteCodevalancheAppArchiveEntries("ws-a", refs, (async () => Response.json({
    ok: true,
    deleted: [],
    failed: [
      { ...refs[0], reason: "changed" },
      { ...refs[1], reason: "running" },
      { ...refs[2], reason: "not-a-reason" },
      { ...refs[3], reason: "protected" },
      { workspaceId: "ws-b", conversationId: "unrequested", reason: "running" },
    ],
  })) as typeof fetch)
  assert.deepEqual(result, { deleted: [], failed: [{ ...refs[0], reason: "changed" }, { ...refs[1], reason: "running" }, refs[2], refs[3]] })
})

test("App Archive loads every page from the single tenant archive catalog endpoint", async () => {
  const calls: string[] = []
  const result = await loadCodevalancheAppArchive(workspaces, (async (url: string) => {
    calls.push(url)
    const secondPage = url.includes("cursor=")
    const workspace = secondPage ? workspaces[0] : workspaces[1]
    return new Response(JSON.stringify({
      ok: true,
      entries: [{
        workspace: { ...workspace, removedFromRegistry: false },
        conversation: { id: `conversation-${workspace.id}`, workspaceId: workspace.id, title: `Chat ${workspace.id}`, archived: true, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: workspace.id === "ws-b" ? "2026-02-01T00:00:00.000Z" : "2026-01-02T00:00:00.000Z" },
      }],
      failedWorkspaceIds: [],
      nextCursor: secondPage ? null : "page-two",
    }), { status: 200, headers: { "content-type": "application/json" } })
  }) as never)

  assert.deepEqual(calls, [
    "/api/codevalanche-desktop/archive/conversations?limit=200&details=1",
    "/api/codevalanche-desktop/archive/conversations?limit=200&details=1&cursor=page-two",
  ])
  assert.deepEqual(result.entries.map((entry) => [entry.workspace.id, entry.conversation.id]), [
    ["ws-b", "conversation-ws-b"],
    ["ws-a", "conversation-ws-a"],
  ])
  assert.deepEqual(result.failedWorkspaceIds, [])
})

test("one unavailable project cannot hide archived conversations from healthy projects", async () => {
  const result = await loadCodevalancheAppArchive(workspaces, (async () => {
    return new Response(JSON.stringify({
      ok: true,
      entries: [{
        workspace: { ...workspaces[1], removedFromRegistry: false },
        conversation: { id: "conversation-b", workspaceId: "ws-b", title: "Healthy archive", archived: true, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-02-01T00:00:00.000Z" },
      }],
      failedWorkspaceIds: ["ws-a"],
      nextCursor: null,
    }), { status: 200, headers: { "content-type": "application/json" } })
  }) as never)
  assert.deepEqual(result.entries.map((entry) => entry.conversation.id), ["conversation-b"])
  assert.deepEqual(result.failedWorkspaceIds, ["ws-a"])
})

test("App Archive discards an expired snapshot and retries from page one exactly once", async () => {
  const calls: string[] = []
  const result = await loadCodevalancheAppArchive(workspaces, (async (url: string) => {
    calls.push(url)
    if (calls.length === 2) {
      return new Response(JSON.stringify({
        ok: false,
        errorCode: "archive_catalog_restart_required",
        error: "Archive catalog changed. Reloading from the beginning is required.",
      }), { status: 409, headers: { "content-type": "application/json" } })
    }
    const restarted = calls.length >= 3
    const secondPage = url.includes("cursor=")
    return new Response(JSON.stringify({
      ok: true,
      entries: [{
        workspace: { ...workspaces[0], removedFromRegistry: false },
        conversation: {
          id: restarted ? (secondPage ? "new-two" : "new-one") : "stale-one",
          workspaceId: "ws-a",
          title: restarted ? "New snapshot" : "Stale snapshot",
          archived: true,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: secondPage ? "2026-01-01T00:00:00.000Z" : "2026-02-01T00:00:00.000Z",
        },
      }],
      failedWorkspaceIds: [],
      nextCursor: secondPage ? null : (restarted ? "new-page-two" : "expired-page-two"),
    }), { status: 200, headers: { "content-type": "application/json" } })
  }) as never)

  assert.equal(calls.filter((url) => !url.includes("cursor=")).length, 2)
  assert.equal(calls.length, 4)
  assert.deepEqual(result.entries.map((entry) => entry.conversation.id), ["new-one", "new-two"])
})

test("a catalog row whose origin is absent from the live workspace list is shown but refused restore", async () => {
  const removedWorkspace = { id: "ws-gone", name: "Gone", rootDir: "C:/projects/gone", removedFromRegistry: true }
  const result = await loadCodevalancheAppArchive(workspaces, (async () => new Response(JSON.stringify({
    ok: true,
    entries: [{
      workspace: removedWorkspace,
      conversation: {
        id: "conversation-gone",
        workspaceId: "ws-gone",
        title: "Preserved archive",
        archived: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-02-01T00:00:00.000Z",
        archiveRecord: {
          archivedAt: "2026-02-01T00:00:00.000Z",
          reason: "manual",
          inactiveDays: null,
          originWorkspaceId: "ws-gone",
          originWorkspaceName: "Gone",
          originWorkspaceRootDir: "C:/projects/gone",
          originProjectless: false,
        },
      },
    }],
    failedWorkspaceIds: [],
    nextCursor: null,
  }), { status: 200, headers: { "content-type": "application/json" } })) as never)

  const rows = buildCodevalancheAppArchiveRows({
    sources: projectCodevalancheAppArchiveSources(result.entries),
    projects: workspaces,
    projectlessWorkspaceIds: [],
  })
  assert.equal(rows[0]?.restoreTarget.kind, "project_missing")
  assert.equal(rows[0]?.restorable, false)
  const plan = buildCodevalancheAppArchiveUnarchivePlan({
    rows,
    selectedKeys: ["ws-gone:conversation-gone"],
  })
  assert.deepEqual(plan.restore, [])
  assert.deepEqual(plan.refused.map((row) => row.key), ["ws-gone:conversation-gone"])
})

test("a removed legacy row without archive provenance stays visible but cannot be unarchived", async () => {
  const entries = [{
    workspace: { id: "ws-legacy-gone", name: "Legacy Gone", rootDir: "D:/last-known/legacy", removedFromRegistry: true },
    conversation: {
      id: "legacy-archive",
      workspaceId: "ws-legacy-gone",
      title: "Legacy archive",
      archived: true,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-02-01T00:00:00.000Z",
      archiveRecord: null,
    },
  }] as never
  const sources = projectCodevalancheAppArchiveSources(entries)
  assert.equal(sources[0]?.removedFromRegistry, true)

  const rows = buildCodevalancheAppArchiveRows({
    sources,
    projects: workspaces,
    projectlessWorkspaceIds: [],
  })
  assert.equal(rows[0]?.projectName, "Legacy Gone")
  assert.equal(rows[0]?.projectRootDir, "D:/last-known/legacy")
  assert.equal(rows[0]?.restoreTarget.kind, "project_missing")
  assert.equal(rows[0]?.restorable, false)
})

test("Unarchive patches the exact original workspace and conversation without copying", async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = []
  const entry = {
    workspace: { id: "ws-a", name: "Alpha", rootDir: "C:/projects/alpha" },
    conversation: { id: "conversation-a", title: "Original", archived: true, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" },
  } as never
  const restored = await unarchiveCodevalancheAppArchiveEntry(entry, (async (url: string, init?: RequestInit) => {
    requests.push({ url, init })
    return new Response(JSON.stringify({ ok: true, conversation: { ...entry.conversation, archived: false } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as never)

  assert.equal(restored.id, "conversation-a")
  assert.deepEqual(requests, [{
    url: "/api/codevalanche/workspaces/ws-a/conversations/conversation-a",
    init: { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ archived: false }) },
  }])
})

test("a restored chat reaches the open sidebar at once, carrying the row that sorts it newest (20 Oct 2026)", async () => {
  // The sidebar under Settings takes the row from `detail.conversation`; a
  // bare event carried nothing, so the chat came back only with a later read.
  const events: unknown[] = []
  const target = new EventTarget()
  target.addEventListener("codevalanche-conversations-changed", (event) => events.push((event as CustomEvent).detail))
  const previousWindow = (globalThis as { window?: unknown }).window
  ;(globalThis as { window?: unknown }).window = target
  const restoredRow = {
    id: "conversation-old", workspaceId: "ws-a", title: "Old", archived: false, pinned: false,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-10-20T09:00:00.000Z",
  }
  try {
    const result = await unarchiveCodevalancheAppArchiveEntries([{ workspaceId: "ws-a", conversationId: "conversation-old" }], (async () =>
      new Response(JSON.stringify({ ok: true, conversation: restoredRow }), { status: 200, headers: { "content-type": "application/json" } })) as never)
    assert.deepEqual(result.restored, [{ workspaceId: "ws-a", conversationId: "conversation-old" }])
    await unarchiveCodevalancheAppArchiveEntries([{ workspaceId: "ws-a", conversationId: "refused" }], (async () =>
      new Response(JSON.stringify({ ok: false, error: "nope" }), { status: 409 })) as never)
  } finally {
    ;(globalThis as { window?: unknown }).window = previousWindow
  }
  assert.deepEqual(events, [{ conversation: restoredRow }], "one event per restored row, none for a refused one")
  // The unarchive is the row's latest change, so the newest-first list puts it on top.
  const listed = [
    { workspace: { id: "ws-a" }, conversation: { id: "recent", createdAt: "2026-10-19T00:00:00.000Z", updatedAt: "2026-10-19T12:00:00.000Z" } },
    { workspace: { id: "ws-a" }, conversation: restoredRow },
  ] as never
  assert.deepEqual(sortSidebarConversationEntries(listed, "updated").map((entry) => entry.conversation.id), ["conversation-old", "recent"])
})
