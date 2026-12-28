import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../_helpers/repair-r09/L2/_loader/register.mts"
import "../helpers/codevalancheLocalizationTestBundles.mts"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test, { mock } from "node:test"

// Neon P2 (24 Nov 2026): Ctrl+Shift+[ / ] stepped onto archived and deleted chats, did nothing from a new draft,
// and moved under a board that still covered the conversation.
const storage = new Map<string, string>()
;(globalThis as { window?: unknown }).window = {
  sessionStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => void storage.set(key, value) },
  location: { search: "", origin: "https://studio.test" },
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

test("a new conversation, previous/next and opening a folder wait for the answer about unfinished work, with the board out of the way", async () => {
  const { registerStudioMixProtection } = await import("../../app/studio/_components/codevalancheStudioMixProtection.ts")
  let asked = 0, unfinished = true
  const done: string[] = []
  const release = registerStudioMixProtection(() => unfinished ? "Discard edits?" : null, () => { asked += 1; return true })
  const desktop = globalThis as { codevalancheDesktop?: unknown }
  desktop.codevalancheDesktop = { pickWorkspaceFolder: async () => { done.push("picker"); return { ok: true, canceled: true } } }
  const actions = createCodevalancheStudioShellActions({
    studioStateRef: { current: { selectedWorkspace: { id: "w1" }, selectedConversationId: "a", conversationSummaries: rows, workspaces: [] } },
    setPendingConversationNavigation: () => {}, setError: () => {}, setIsOpeningLocalWorkspaceFolder: () => {},
    router: { push: () => void done.push("went") },
  } as never)
  try {
    for (const leave of [() => actions.startNewConversation(), () => actions.navigateConversation("next"), () => actions.navigateConversation("prev"), () => actions.handleOpenFolderFromMenu()]) {
      boards.showCodevalancheStudioHomeBoard("conversations")
      await leave()
      assert.equal(JSON.parse(storage.get("codevalanche-studio:home-boards:v1") ?? "{}").board, null)
    }
    assert.deepEqual([asked, done], [4, []])
    unfinished = false
    actions.navigateConversation("next")
    await actions.handleOpenFolderFromMenu()
    assert.deepEqual([asked, done], [4, ["went", "picker"]])
  } finally {
    release()
    delete desktop.codevalancheDesktop
  }
})

test("a GitHub import asks before its folder is chosen, then opens the project it made", async () => {
  const { registerStudioMixProtection } = await import("../../app/studio/_components/codevalancheStudioMixProtection.ts")
  let asked = 0, unfinished = true
  const done: string[] = []
  const release = registerStudioMixProtection(() => unfinished ? "Discard edits?" : null, () => { asked += 1; return true })
  const desktop = globalThis as { codevalancheDesktop?: unknown }, realFetch = globalThis.fetch
  desktop.codevalancheDesktop = { pickGithubImportFolder: async () => { done.push("picker"); return { ok: true, canceled: false, path: "C:\\work", pickerProof: "p." + "s".repeat(43) } } }
  globalThis.fetch = (async () => { done.push("import"); return Response.json({ ok: true, workspace: { id: "w9", name: "Repo" } }) }) as typeof fetch
  const actions = createCodevalancheStudioShellActions({
    studioStateRef: { current: { workspaces: [] } }, setError: (error: unknown) => { if (error) done.push("error") },
    setIsImportingGithubProject: () => {}, setPendingWorkspaceNavigation: () => {},
    router: { push: (url: string) => void done.push(url), refresh: () => {} },
  } as never)
  try {
    await actions.handleGithubProjectImport("https://github.com/example/repo")
    assert.deepEqual([asked, done], [1, []])
    unfinished = false
    await actions.handleGithubProjectImport("https://github.com/example/repo")
    assert.deepEqual([asked, done], [1, ["picker", "import", "/studio?workspaceId=w9&conversationId=draft-new"]])
  } finally {
    release()
    globalThis.fetch = realFetch
    delete desktop.codevalancheDesktop
  }
})

test("Back and Forward in the menu wait for the answer about unfinished work, with the board out of the way", async () => {
  const { registerStudioMixProtection } = await import("../../app/studio/_components/codevalancheStudioMixProtection.ts")
  let asked = 0, unfinished = true
  const went: string[] = []
  const release = registerStudioMixProtection(() => unfinished ? "Discard edits?" : null, () => { asked += 1; return true })
  const { moveThroughHistory } = createCodevalancheStudioShellActions({ router: { back: () => void went.push("back"), forward: () => void went.push("forward") } } as never)
  try {
    for (const direction of ["back", "forward"] as const) {
      boards.showCodevalancheStudioHomeBoard("pages")
      moveThroughHistory(direction)
      assert.equal(JSON.parse(storage.get("codevalanche-studio:home-boards:v1") ?? "{}").board, null)
    }
    assert.deepEqual([asked, went], [2, []])
    unfinished = false
    moveThroughHistory("back")
    moveThroughHistory("forward")
    assert.deepEqual([asked, went], [2, ["back", "forward"]])
  } finally {
    release()
  }
  // The menu has no other way back.
  assert.doesNotMatch(await readFile(new URL("../../app/studio/_components/CodevalancheStudioShell.tsx", import.meta.url), "utf8"), /router\.(?:back|forward)\(/)
})

test("a link from a notification asks unless its conversation is already open", async () => {
  const { registerStudioMixProtection } = await import("../../app/studio/_components/codevalancheStudioMixProtection.ts")
  let asked = 0, unfinished = true
  const went: string[] = []
  const release = registerStudioMixProtection(() => unfinished ? "Discard edits?" : null, () => { asked += 1; return true })
  const { openDesktopLink } = createCodevalancheStudioShellActions({
    studioStateRef: { current: { selectedWorkspace: { id: "w1" }, selectedConversationId: "a" } }, router: { push: (href: string) => void went.push(href) },
  } as never)
  const here = "/studio?workspaceId=w1&conversationId=a", there = "/studio?workspaceId=w1&conversationId=b"
  try {
    openDesktopLink(there)
    openDesktopLink("/studio?workspaceId=w2&conversationId=a")
    assert.deepEqual([asked, went], [2, []])
    openDesktopLink(here)
    unfinished = false
    openDesktopLink(there)
    assert.deepEqual([asked, went], [2, [here, there]])
  } finally {
    release()
  }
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
