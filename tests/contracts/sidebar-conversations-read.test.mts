import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { readSidebarConversations } from "../../lib/codevalanche/workspace/readSidebarConversations.ts"

const item = { id: "c", workspaceId: "w", title: "Chat", updatedAt: "2026-01-01T00:00:00Z", archived: false }
const other = { ...item, id: "other" }
const body = (conversations: unknown[], change = {}) => ({ ok: true, conversations, ...change })
const first = body([item], { paged: true, nextCursor: "cursor", totalCount: 2 })

function read(pages: unknown[], visible: string[][] = [], controller = new AbortController(), status = 200) {
  const component = readFileSync(new URL("../../app/studio/_components/useCodevalancheStudioSidebarConversations.ts", import.meta.url), "utf8")
  const source = component.slice(component.indexOf("export const CODEVALANCHE_STUDIO_SIDEBAR_CONVERSATIONS_PAGE_TIMEOUT_MS"),
    component.indexOf("export function useCodevalancheStudioSidebarConversations(")).replaceAll("export ", "")
  const ports = {
    readSidebarConversations, CodevalancheStudioError: Error, CODEVALANCHE_STUDIO_ERROR_CODE: { sidebarLoadChatsFailed: "read_failed" },
    studioT: (key: string) => key, createCodevalancheStudioRequestError: () => new Error("read_failed"),
  }
  const [fetchList, fetchPage] = Function(...Object.keys(ports), stripTypeScriptTypes(source)
    + "\nreturn [readCodevalancheStudioConversationListInPages, fetchCodevalancheStudioSidebarConversationsPage]")(...Object.values(ports))
  return fetchList({
    signal: controller.signal,
    onFirstPage: (rows: typeof item[]) => visible.push(rows.map(row => row.id)),
    fetchPage: (url: string) => fetchPage({ url, workspaceId: "w", signal: controller.signal,
      fetch: async () => Response.json(pages.shift(), { status }) }),
  })
}

test("a paged read paints the newest rows then resolves to a single fresh snapshot", async () => {
  const visible: string[][] = []
  const rows = await read([first, body([other])], visible)
  assert.deepEqual(visible, [["c"]])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, "other")
})

test("legacy unpaged responses and disabled pagination work without losing metadata", async () => {
  for (const extra of [{}, { paged: false, nextCursor: null, totalCount: 1 }]) {
    const rows = await read([body([{ ...item, note: "future" }], extra)])
    assert.equal(rows[0].note, "future")
    assert.equal(rows[0].titleSource, "user")
    assert.equal(rows[0].lastActivityId, null)
  }
  assert.deepEqual(await read([body([])]), [])
})

test("unreadable rows cannot seed the complete-list cache and leave valid rows visible", async () => {
  for (const bad of [null, { ...other, title: [] }, { ...other, workspaceId: "wrong" }, { ...other, pinned: 1 },
    { ...other, deletedAt: "removed" }, { ...other, projectlessTaskBinding: { managed: true, workspaceId: "w", conversationId: "wrong" } }]) {
    const visible: string[][] = []
    await assert.rejects(read([body([bad, item])], visible), /read_failed/u)
    assert.deepEqual(visible, [["c"]])
  }
})

test("neither occurrence of a repeated conversation identity is trusted", async () => {
  const visible: string[][] = []
  await assert.rejects(read([body([other, item, { ...other, title: "other" }])], visible), /read_failed/u)
  assert.deepEqual(visible, [["c"]])
})

test("contradictory paging, refusals and another workspace never confirm the list", async () => {
  for (const change of [{ ok: 1 }, { error: "broken" }, { workspaceId: "wrong" }, { paged: "true" },
    { paged: false, nextCursor: "more" }, { nextCursor: 2 }, { totalCount: 2 }, { totalCount: 1.1 },
    { paged: true, totalCount: 1, nextCursor: "more" }]) {
    await assert.rejects(read([body([item], change)]), /read_failed/u)
  }
  await assert.rejects(read([body([item])], [], new AbortController(), 503), /read_failed/u)
})

test("a second page that is still partial cannot replace the complete list", async () => {
  for (const last of [first, body([null])]) await assert.rejects(read([first, last]), /read_failed/u)
  const visible: string[][] = []
  await assert.rejects(read([first, body([other, null])], visible), /read_failed/u)
  assert.deepEqual(visible, [["c"], ["other"]])
})

test("a cancelled response never publishes even if the transport resolves", async () => {
  const controller = new AbortController()
  const visible: string[][] = []
  controller.abort()
  await assert.rejects(read([first], visible, controller), { name: "AbortError" })
  assert.deepEqual(visible, [])
})

const choice = { version: 2, kind: "exact", driverId: "codex", harnessId: "codex", modelId: "m" }
for (const [name, modelPreference] of [
  ["a retired model driver", { modelChoice: { ...choice, driverId: "retired" }, reasoningEffort: "high" }],
  ["a preference without its effort", { modelChoice: choice }],
  ["a preference saved as plain text", "codex:m"],
] as const) {
  test("a conversation with " + name + " stays listed without a preference", async () => {
    const rows = await read([body([{ ...item, modelPreference }, other])])
    assert.deepEqual(rows.map((row: typeof item) => row.id), ["c", "other"])
    assert.equal(rows[0].modelPreference, null)
    const alone = readSidebarConversations(body([{ ...item, modelPreference }]), "w")
    assert.ok(alone.ok)
    assert.equal(alone.incomplete, false)
    assert.equal(alone.conversations[0]?.title, item.title)
  })
}
