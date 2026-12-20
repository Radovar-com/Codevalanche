import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../_helpers/repair-r09/L2/_loader/register.mts"
import "../helpers/codevalancheLocalizationTestBundles.mts"
import assert from "node:assert/strict"
import test, { mock } from "node:test"

// Neon P2 (24 Nov 2026): Ctrl+Shift+[ / ] stepped onto archived and deleted chats, did nothing from a new draft,
// and moved under a board that still covered the conversation.
const storage = new Map<string, string>()
;(globalThis as { window?: unknown }).window = {
  sessionStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => void storage.set(key, value) },
  location: { search: "" },
}
mock.module("next/navigation", { exports: { useRouter: () => ({}), usePathname: () => "/studio", useSearchParams: () => new URLSearchParams() } })
const { createCodevalancheStudioShellActions, pickCodevalancheStudioAdjacentConversation } = await import("../../app/studio/_components/codevalancheStudioShellActions.ts")
const boards = await import("../../app/studio/_components/codevalancheStudioHomeBoardsStore.ts")

type Row = { id: string; title: string; archived: boolean; deletedAt?: string | null }
const rows: Row[] = [
  { id: "a", title: "A", archived: false },
  { id: "x", title: "X", archived: true },
  { id: "b", title: "B", archived: false },
  { id: "d", title: "D", archived: false, deletedAt: "2026-11-24T10:00:00.000Z" },
  { id: "c", title: "C", archived: false },
]
const pick = (current: string, direction: "prev" | "next", list: Row[] = rows) =>
  pickCodevalancheStudioAdjacentConversation(list as never, current, direction)?.id ?? null

test("previous/next skips archived and deleted chats and wraps around", () => {
  assert.equal(pick("a", "next"), "b")
  assert.equal(pick("b", "next"), "c")
  assert.equal(pick("c", "next"), "a")
  assert.equal(pick("a", "prev"), "c")
  assert.equal(pick("c", "prev"), "b")
})

test("from a new draft, next goes to the first chat and previous to the last", () => {
  assert.equal(pick("__draft__", "next"), "a")
  assert.equal(pick("__draft__", "prev"), "c")
  assert.equal(pick("__draft__", "next", [rows[1]]), null, "nothing live to go to")
  assert.equal(pick("a", "next", [rows[0], rows[1]]), null, "the only live chat stays put")
})

test("stepping to another chat closes the board that covers the conversation", () => {
  const pushed: string[] = []
  boards.showCodevalancheStudioHomeBoard("conversations")
  const actions = createCodevalancheStudioShellActions({
    studioStateRef: { current: { selectedWorkspace: { id: "w1" }, selectedConversationId: "a", conversationSummaries: rows, workspaces: [] } },
    setPendingConversationNavigation: () => {},
    router: { push: (url: string) => void pushed.push(url) },
  } as never)
  actions.navigateConversation("next")
  assert.deepEqual(pushed, ["/studio?workspaceId=w1&conversationId=b"])
  assert.equal(JSON.parse(storage.get("codevalanche-studio:home-boards:v1") ?? "{}").board, null)
})

test("previous/next walks the chats in the order the sidebar shows them, without the ones it hides", () => {
  // Stored order: newest first. The sidebar shows the pinned "c" on top, then "a", then "b"; "hidden" waits
  // behind "Closed" and "coord" is the Coordinator's chat, neither of which is a row on screen.
  const stored = [
    { id: "a", title: "A", archived: false }, { id: "hidden", title: "H", archived: false },
    { id: "b", title: "B", archived: false }, { id: "coord", title: "K", archived: false, coordinatorIntent: { admittedRunId: null } },
    { id: "c", title: "C", archived: false },
  ]
  const href = (workspaceId: string, id: string) => `/studio?workspaceId=${workspaceId}&conversationId=${id}`
  const sidebar = [
    { id: "c", href: href("w1", "c") }, { id: "a", href: href("w1", "a") }, { id: "other", href: href("w2", "other") },
    { id: "b", href: href("w1", "b") }, { id: "c", href: href("w1", "c") },
  ]
  ;(globalThis as { document?: unknown }).document = {
    querySelectorAll: () => sidebar.map(row => ({ getAttribute: (name: string) => name === "href" ? row.href : row.id })),
  }
  try {
    const pushed: string[] = []
    const step = (current: string, direction: "prev" | "next") => {
      createCodevalancheStudioShellActions({
        studioStateRef: { current: { selectedWorkspace: { id: "w1" }, selectedConversationId: current, conversationSummaries: stored, workspaces: [] } },
        setPendingConversationNavigation: () => {},
        router: { push: (url: string) => void pushed.push(new URLSearchParams(url.split("?")[1]).get("conversationId")!) },
      } as never).navigateConversation(direction)
    }
    step("c", "next"); step("a", "next"); step("b", "next"); step("c", "prev")
    assert.deepEqual(pushed, ["a", "b", "c", "b"], "the next chat is the card under the open one, then wraps to the top")
  } finally {
    delete (globalThis as { document?: unknown }).document
  }
  assert.equal(pickCodevalancheStudioAdjacentConversation(stored as never, "b", "next")?.id, "c",
    "with no sidebar on screen, the Coordinator's chat is still not a stop")
})
