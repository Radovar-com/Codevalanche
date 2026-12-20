import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import {
  buildCodevalancheStudioConversationBrowserKey as key,
  CODEVALANCHE_STUDIO_CONVERSATION_BROWSER_SCOPES_MAX,
  handOffCodevalancheStudioConversationBrowserScope,
  isCodevalancheStudioConversationBrowserDraftHandoff,
  mintCodevalancheStudioDraftBrowserScope,
  readCodevalancheStudioConversationBrowserTabsScope,
} from "../../app/studio/_components/codevalancheStudioConversationBrowserScope.ts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { buildCodevalancheStudioPanesFixtureEntry, codevalancheStudioPanesFixtureStubs } from "../_helpers/codevalancheStudioPanesFixture.mts"

/**
 * Owner bug #162 (12 Oct 2026): the right side panel lost what it showed, and
 * one panel was shared by every conversation. Owner, 14 Oct 2026: the side
 * panel became panes, never opened by themselves. Owner, 14 Oct 2026
 * afternoon: the panes are each CONVERSATION's own -- another conversation
 * shows its own or none, coming back restores them, a New task's go with the
 * conversation it becomes -- and so are the Browser's tabs and the side chats.
 */

test("a conversation's Browser tabs are kept under its own key; a New task gets a scope of its own, bounded", () => {
  const a = key("w1", "c1")
  assert.equal(readCodevalancheStudioConversationBrowserTabsScope({}, a), a)
  assert.equal(key(null, "c1") === key("w2", "c1"), false)
  const none = {}
  assert.equal(mintCodevalancheStudioDraftBrowserScope(none, a), none, "a conversation needs no minted scope")
  const draft = key("w1", "draft-new")
  const minted = mintCodevalancheStudioDraftBrowserScope({}, draft)
  const scope = readCodevalancheStudioConversationBrowserTabsScope(minted, draft)
  assert.notEqual(scope, draft)
  assert.equal(mintCodevalancheStudioDraftBrowserScope(minted, draft), minted, "entering the same New task again keeps its scope")
  let scopes = minted
  for (let index = 0; index < CODEVALANCHE_STUDIO_CONVERSATION_BROWSER_SCOPES_MAX + 3; index += 1) {
    scopes = mintCodevalancheStudioDraftBrowserScope(scopes, key(`w${index + 2}`, "draft-new"))
  }
  assert.equal(Object.keys(scopes).length, CODEVALANCHE_STUDIO_CONVERSATION_BROWSER_SCOPES_MAX)
  assert.equal(Object.hasOwn(scopes, draft), false, "the oldest New task's scope goes first")
})

test("a New task's Browser tabs go with the conversation it becomes, and only then", () => {
  const draft = key("w1", "draft-new")
  const scopes = mintCodevalancheStudioDraftBrowserScope({}, draft)
  const listed = new Set(["c1", "c2"])
  const from = { workspaceId: "w1", conversationId: "draft-new", listedConversationIds: listed }
  assert.equal(isCodevalancheStudioConversationBrowserDraftHandoff({ from, to: { workspaceId: "w1", conversationId: "c3" }, scopes, materializedConversationId: "c3" }), true)
  assert.equal(isCodevalancheStudioConversationBrowserDraftHandoff({ from, to: { workspaceId: "w1", conversationId: "c1" }, scopes }), false, "an existing conversation is not the draft")
  // BUG-P07 B-BROW-03 review (F3): the receipt is the only evidence, so a receipt
  // naming ANOTHER conversation never makes an existing one the draft.
  assert.equal(isCodevalancheStudioConversationBrowserDraftHandoff({ from, to: { workspaceId: "w1", conversationId: "c1" }, scopes, materializedConversationId: "c3" }), false,
    "an existing conversation with a receipt for another conversation is not the draft")
  assert.equal(isCodevalancheStudioConversationBrowserDraftHandoff({ from: { workspaceId: "w1", conversationId: "draft-new" }, to: { workspaceId: "w1", conversationId: "c1" }, scopes, materializedConversationId: "c3" }), false,
    "nor without the live list")
  assert.equal(isCodevalancheStudioConversationBrowserDraftHandoff({ from, to: { workspaceId: "w1", conversationId: "c1" }, scopes, materializedConversationId: null }), false,
    "nor with an empty receipt")
  assert.equal(isCodevalancheStudioConversationBrowserDraftHandoff({ from, to: { workspaceId: "w2", conversationId: "c3" }, scopes }), false)
  assert.equal(isCodevalancheStudioConversationBrowserDraftHandoff({ from: { ...from, conversationId: "c1" }, to: { workspaceId: "w1", conversationId: "c3" }, scopes }), false)
  const moved = handOffCodevalancheStudioConversationBrowserScope(scopes, draft, key("w1", "c3"))
  assert.equal(readCodevalancheStudioConversationBrowserTabsScope(moved, key("w1", "c3")), readCodevalancheStudioConversationBrowserTabsScope(scopes, draft))
  assert.equal(Object.hasOwn(moved, draft), false, "the next New task starts with no tabs")
})

/** The shell's pane wiring with the real hooks, workspace, bar, host and pane content; only the panes' bodies are stand-ins. */
async function mountProjectPanes(t: TestContext) {
  return mountMotionRegression(t, { ...codevalancheStudioPanesFixtureStubs(), entry: buildCodevalancheStudioPanesFixtureEntry() })
}

/** Puts conversation `id` (of the project's `ids`, in `workspaceId`) on screen, once it has rendered. */
async function selectConversation(page: Awaited<ReturnType<typeof mountProjectPanes>>["page"], id: string, ids?: string[], workspaceId?: string) {
  await page.evaluate(([id, ids, workspaceId]) => (window as unknown as { __select: (id: string, ids?: string[], workspaceId?: string) => void }).__select(id as string, ids as string[] | undefined, workspaceId as string | undefined), [id, ids, workspaceId] as const)
  await page.getByText(`Conversation ${id}`, { exact: true }).waitFor()
}

test("#162 collapsing the panel with the Browser open and expanding it again shows the Browser, not the launcher", async (t) => {
  const { page, errors } = await mountProjectPanes(t)
  const select = (id: string, ids?: string[], workspaceId?: string) => selectConversation(page, id, ids, workspaceId)
  const browser = page.getByText("Browser page", { exact: true })
  const files = page.getByText("Open file", { exact: true })
  const region = page.getByTestId("codevalanche-pane-region")
  assert.equal(await region.getAttribute("data-mode"), "closed", "a pane opened by itself")
  await page.getByTestId("codevalanche-pane-bar-browser").click()
  await browser.waitFor()
  await page.getByTestId("codevalanche-pane-bar-files").click()
  await files.waitFor()
  assert.equal(await page.getByTestId("codevalanche-pane-bar-files").getAttribute("aria-pressed"), "true")

  // View > Toggle side panel closes every pane, then brings back the same ones.
  const toggle = page.getByRole("button", { name: "Toggle side panel", exact: true })
  await toggle.click()
  await browser.waitFor({ state: "detached" })
  assert.equal(await region.getAttribute("data-mode"), "closed")
  await toggle.click()
  await browser.waitFor()
  await files.waitFor()

  // The panes are the conversation's: another conversation has none of them.
  await select("c2")
  await browser.waitFor({ state: "detached" })
  assert.equal(await region.getAttribute("data-mode"), "closed", "conversation A's panes showed on B")
  // Another project's conversation has its own panes (none yet), and coming back finds these.
  await select("c9", ["c9"], "w2")
  assert.equal(await region.getAttribute("data-mode"), "closed", "another project's panes opened by themselves")
  await select("c1", ["c1", "c2"], "w1")
  await browser.waitFor()
  await files.waitFor()
  assert.deepEqual(errors, [])
})

/** The kinds of the panes on screen, sorted, once they are `expected` or 5 s passed (a switch renders after the call returns). */
async function openPanes(page: Awaited<ReturnType<typeof mountProjectPanes>>["page"], expected: readonly string[]) {
  await page.waitForFunction((expected) => Array.from(document.querySelectorAll("[data-codevalanche-pane]"), (pane) => pane.getAttribute("data-codevalanche-pane")).sort().join() === expected,
    expected.join(), { timeout: 5000 }).catch(() => undefined)
  return page.locator("[data-codevalanche-pane]").evaluateAll((panes) => panes.map((pane) => pane.getAttribute("data-codevalanche-pane")).sort())
}

test("owner 14 Oct afternoon: each conversation keeps its own panes; B never shows A's, A gets them back, a reload restores both, a new conversation starts empty", async (t) => {
  const { page, errors } = await mountProjectPanes(t)
  const select = (id: string, ids?: string[], workspaceId?: string) => selectConversation(page, id, ids, workspaceId)
  const bar = (kind: string) => page.getByTestId(`codevalanche-pane-bar-${kind}`)

  // A: Browser and Terminal.
  await bar("browser").click()
  await bar("terminal").click()
  assert.deepEqual(await openPanes(page, ["browser", "terminal"]), ["browser", "terminal"])
  // B: nothing of A's; it opens Files and Changes of its own.
  await select("c2")
  assert.deepEqual(await openPanes(page, []), [], "conversation A's panes showed on B")
  assert.equal(await bar("browser").getAttribute("aria-pressed"), "false")
  await bar("files").click()
  await bar("changes").click()
  assert.deepEqual(await openPanes(page, ["changes", "files"]), ["changes", "files"])
  // Back to A: its own, and B's are not there.
  await select("c1")
  assert.deepEqual(await openPanes(page, ["browser", "terminal"]), ["browser", "terminal"], "coming back to A did not restore its panes")
  // Ctrl+\ (close all) acts on A only.
  await page.evaluate(() => (window as unknown as { __panes: { closeAll: () => Promise<void> } }).__panes.closeAll())
  assert.deepEqual(await openPanes(page, []), [])
  await select("c2")
  assert.deepEqual(await openPanes(page, ["changes", "files"]), ["changes", "files"], "closing A's panes wiped B's")
  // A new conversation (one this window never saw) starts with none.
  await select("c7", ["c1", "c2", "c7"])
  assert.deepEqual(await openPanes(page, []), [], "a new conversation opened panes by itself")

  // A reload (an app restart, from this computer's copy): each conversation's own come back.
  await page.reload()
  await page.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true)
  assert.deepEqual(await openPanes(page, []), [], "A's panes, closed before the reload, came back open")
  await select("c2")
  assert.deepEqual(await openPanes(page, ["changes", "files"]), ["changes", "files"], "B's panes were not kept across the reload")
  // Toggle side panel in A brings back only what it closed in A, in this window.
  await select("c1")
  await page.evaluate(() => (window as unknown as { __panes: { toggleAll: () => void } }).__panes.toggleAll())
  assert.deepEqual(await openPanes(page, ["files"]), ["files"], "Toggle side panel opened what another conversation had")
  assert.deepEqual(errors, [])
})

test("owner 14 Oct afternoon: a New task starts with no panes, keeps them when its first message makes it a conversation, and the next New task starts empty", async (t) => {
  const { page, errors } = await mountProjectPanes(t)
  const select = (id: string, ids?: string[], workspaceId?: string) => selectConversation(page, id, ids, workspaceId)
  const bar = (kind: string) => page.getByTestId(`codevalanche-pane-bar-${kind}`)
  await bar("files").click()
  assert.deepEqual(await openPanes(page, ["files"]), ["files"])
  await select("draft-new")
  assert.deepEqual(await openPanes(page, []), [], "a New task started with another conversation's panes")
  await bar("browser").click()
  await bar("terminal").click()
  assert.deepEqual(await openPanes(page, ["browser", "terminal"]), ["browser", "terminal"])
  // The first message: the New task becomes c3, which was not listed when it was entered.
  await select("c3", ["c1", "c2", "c3"])
  assert.deepEqual(await openPanes(page, ["browser", "terminal"]), ["browser", "terminal"], "the New task's panes did not go with the conversation it became")
  // The next New task starts empty, and c3 keeps them.
  await select("draft-new", ["c1", "c2", "c3"])
  assert.deepEqual(await openPanes(page, []), [], "the next New task showed the panes that went with c3")
  await select("c3", ["c1", "c2", "c3"])
  assert.deepEqual(await openPanes(page, ["browser", "terminal"]), ["browser", "terminal"])
  // An existing conversation entered from a New task is not the New task.
  await select("draft-new", ["c1", "c2", "c3"])
  await bar("changes").click()
  await select("c2", ["c1", "c2", "c3"])
  assert.deepEqual(await openPanes(page, []), [], "a listed conversation took the New task's panes")
  // A New task asked for again (the sidebar's New task) starts with no panes.
  await select("draft-new", ["c1", "c2", "c3"])
  assert.deepEqual(await openPanes(page, ["changes"]), ["changes"], "an unsent New task lost its panes on a visit elsewhere")
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("codevalanche-studio-new-chat-requested", { detail: { workspaceId: "w1" } })))
  assert.deepEqual(await openPanes(page, []), [], "New task kept the previous New task's panes")
  assert.deepEqual(errors, [])
})

test("owner 14 Oct afternoon: switching conversations with an unsaved file in Files neither asks to discard it nor loses it", async (t) => {
  // The editor's buffer is the project's (the shell's file editor controller);
  // the Files pane only shows it. Its body here edits that buffer.
  const { page, errors } = await mountMotionRegression(t, {
    ...codevalancheStudioPanesFixtureStubs({
      "app/studio/_components/containers/FileEditorContainer": 'const React=require("react");exports.FileEditorContainer=props=>React.createElement("textarea",{"aria-label":"Editor buffer",value:props.controller.buffer,onChange:event=>props.controller.setBuffer(event.target.value)});exports.useFileEditorController=()=>null;',
    }),
    entry: buildCodevalancheStudioPanesFixtureEntry(),
  })
  const select = (id: string, ids?: string[], workspaceId?: string) => selectConversation(page, id, ids, workspaceId)
  const editor = page.getByLabel("Editor buffer")
  await page.getByTestId("codevalanche-pane-bar-files").click()
  await editor.fill("unsaved edit")
  await select("c2")
  await editor.waitFor({ state: "detached" })
  // B opens Files too: the same project's buffer, untouched.
  await page.getByTestId("codevalanche-pane-bar-files").click()
  assert.equal(await editor.inputValue(), "unsaved edit", "the buffer was lost on a conversation switch")
  await page.getByTestId("codevalanche-pane-bar-files").click()
  await editor.waitFor({ state: "detached" })
  await select("c1")
  assert.equal(await editor.inputValue(), "unsaved edit", "coming back lost the unsaved buffer")
  // Only B's explicit close asked; the switches never did.
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __confirmCloseCalls: string[][] }).__confirmCloseCalls), [["files"]])
  assert.deepEqual(errors, [])
})

test("owner 14 Oct: a page another conversation's run opens waits in THAT conversation's Browser tabs; no pane opens by itself, there or on screen", async (t) => {
  // A run's Browser tabs as the desktop browser keeps them, per scope; the
  // Browser pane's body lists the pages of the tabs it shows. `onBackgroundOpen`
  // is called as the real module calls it: nothing may open a pane from it.
  const { page, errors } = await mountMotionRegression(t, {
    ...codevalancheStudioPanesFixtureStubs({
      "app/studio/_components/codevalancheStudioBrowserConversationTabs": "const pages=window.__runPages=window.__runPages||{};exports.codevalancheStudioBrowserConversationTabs={forConversation:(scope,workspaceId,onBackgroundOpen)=>({owner:null,openHidden:async url=>{(pages[scope]=pages[scope]||[]).push(url);onBackgroundOpen?.();return {tabId:url}}})};",
      "app/studio/_components/CodevalancheStudioBrowserPanel": 'const React=require("react");exports.CodevalancheStudioBrowserPanel=props=>React.createElement("div",null,React.createElement("p",null,"Browser page"),React.createElement("p",{"data-browser-pages":"shown"},(window.__runPages?.[props.tabsScopeKey]??[]).join(" ")||"no pages"),props.headerControls);',
    }),
    entry: buildCodevalancheStudioPanesFixtureEntry(),
  })
  const select = (id: string, ids?: string[], workspaceId?: string) => selectConversation(page, id, ids, workspaceId)
  const runOpensPage = (conversationId: string, url: string) => page.evaluate(([id, url]) =>
    (window as unknown as { __browserTabsOf: (id: string) => { openHidden: (url: string, options: object) => Promise<unknown> } }).__browserTabsOf(id!)
      .openHidden(url!, { signal: new AbortController().signal, timeoutMs: 1000 }), [conversationId, url] as const)
  const pages = () => page.locator("p[data-browser-pages]").textContent()
  const bar = (kind: string) => page.getByTestId(`codevalanche-pane-bar-${kind}`)

  await bar("files").click()
  assert.deepEqual(await openPanes(page, ["files"]), ["files"])
  // Conversation B's run opens a page while A is on screen: A is left as it is.
  await runOpensPage("c2", "https://example.test/waiting")
  await page.waitForTimeout(50)
  assert.deepEqual(await openPanes(page, ["files"]), ["files"], "another conversation's page opened a pane on the one on screen")
  // On B, its Browser pane stays closed until the person opens it; then the page is there.
  await select("c2")
  await page.waitForTimeout(50)
  assert.deepEqual(await openPanes(page, []), [], "another conversation's run opened its Browser pane by itself")
  assert.equal(await page.getByTestId("codevalanche-pane-region").getAttribute("data-mode"), "closed")
  await bar("browser").click()
  assert.deepEqual(await openPanes(page, ["browser"]), ["browser"])
  assert.equal(await pages(), "https://example.test/waiting", "the page did not wait in its conversation's own tabs")
  // The conversation on screen's own run opens nothing by itself either, and A's Browser shows only A's page.
  await select("c1")
  await runOpensPage("c1", "https://example.test/own")
  await page.waitForTimeout(50)
  assert.deepEqual(await openPanes(page, ["files"]), ["files"], "a run opened a pane on the conversation on screen by itself")
  await bar("browser").click()
  assert.deepEqual(await openPanes(page, ["browser", "files"]), ["browser", "files"])
  assert.equal(await pages(), "https://example.test/own", "conversation A's Browser showed B's page")
  assert.deepEqual(errors, [])
})

test("owner 12 Oct 2026: each conversation's Browser shows its own tabs; a New task's tabs go with the conversation it becomes, and the next New task has none", async (t) => {
  const { page, errors } = await mountProjectPanes(t)
  const select = (id: string, ids?: string[], workspaceId?: string) => selectConversation(page, id, ids, workspaceId)
  const browser = page.getByText("Browser page", { exact: true })
  const openBrowser = async () => { await page.getByRole("button", { name: "Open browser", exact: true }).click(); await browser.waitFor() }
  /** The tabs the Browser shows once it shows a scope ending as expected (the switch renders after the call returns). */
  const scope = async (ending: string) => {
    await page.waitForFunction((ending) => document.querySelector("p[data-browser-tabs]")?.textContent?.endsWith(ending), ending, { timeout: 5000 })
      .catch(() => undefined)
    return String(await page.locator("p[data-browser-tabs]").textContent())
  }

  await openBrowser()
  const a = await scope("taking c1")
  assert.equal(a.endsWith("c1 taking c1"), true, `conversation A's Browser shows A's tabs and takes A's pages (${a})`)
  await select("c2")
  await openBrowser()
  const b = await scope("taking c2")
  assert.notEqual(b, a, "conversation B shows A's tabs")
  assert.equal(b.endsWith("c2 taking c2"), true, b)
  await select("c1")
  assert.equal(await scope("taking c1"), a, "coming back to A shows A's tabs again")

  // A New task: tabs of its own, kept when its first message makes it a conversation.
  await select("draft-new")
  await openBrowser()
  const draft = await scope("taking draft-new")
  assert.equal([a, b].some((other) => draft.startsWith(other.split(" ")[0]!)), false, "the New task shows another conversation's tabs")
  // Its first message is accepted as conversation c3 (the queue authority's materialization), then the app goes there.
  await page.evaluate(() => (window as unknown as { __materialize: (from: string, to: string) => void }).__materialize("draft-new", "c3"))
  await select("c3", ["c1", "c2", "c3"])
  assert.equal(await scope("taking c3"), `${draft.split(" ")[0]} taking c3`, "the New task's tabs did not go with the conversation it became")
  // The next New task starts with no tabs: not the ones that went with c3.
  await select("draft-new", ["c1", "c2", "c3"])
  await openBrowser()
  const nextDraft = await scope("taking draft-new")
  assert.notEqual(nextDraft.split(" ")[0], draft.split(" ")[0], "the next New task showed the tabs that went with the conversation")
  assert.deepEqual(errors, [])
})
