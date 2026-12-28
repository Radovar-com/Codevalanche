import type { Page } from "@playwright/test"
import type { Plugin } from "esbuild"
import assert from "node:assert/strict"
import test from "node:test"
import { bundleGitPanel, launchGitPanelBrowser, mountGitPanel } from "../_helpers/gitPanelMountedFixture.mts"
import { chromeOnly, mixPage } from "../helpers/mixBrowser.mts"

// The conversation's real menu and import window, over a conversation with unfinished work.
const fixture = `
import { createRoot } from "react-dom/client"
import { CodevalancheConversationOptionsMenu } from "./app/studio/_components/CodevalancheConversationOptionsMenu.tsx"
import { CodevalancheConversationImportDialog } from "./app/studio/_components/CodevalancheConversationTransfer.tsx"
import { syncConversationFromSource } from "./app/studio/_components/codevalancheConversationMenuMutations.ts"
import { registerStudioMixProtection } from "./app/studio/_components/codevalancheStudioMixProtection.ts"
history.replaceState(null, "", "/studio?workspaceId=w1&conversationId=c1")
const qa = window.qa = { went: [], writes: [], asked: 0, unfinished: true }
registerStudioMixProtection(() => qa.unfinished ? "Discard edits?" : null, () => { qa.asked++; return true })
window.fetch = async (url, init) => {
  if (init?.method && init.method !== "GET") qa.writes.push(init.method)
  return Response.json({ ok: false, error: "refused" }, { status: 500 })
}
qa.router = { push: href => qa.went.push(href), refresh() {}, replace() {} }
qa.sync = () => syncConversationFromSource({ workspaceId: "w1", router: qa.router, sync: async () => ({ outcome: "forked", forkedConversationId: "c9" }) })
const row = id => ({ id, workspaceId: "w1", title: id, pinned: false, archived: false, createdAt: "2026-12-28T09:00:00Z", updatedAt: "2026-12-28T09:00:00Z", lastRunId: null, lastActivityId: null, readAt: null })
const menu = (id, isActive) => <CodevalancheConversationOptionsMenu key={id} workspaceId="w1" workspace={{ id: "w1", name: "Shop", rootDir: "C:/shop" }}
  conversations={[row("c1"), row("c2")]} conversation={row(id)} isActive={isActive} triggerLabel={"Menu " + id} align="start"/>
const root = createRoot(document.getElementById("app"))
qa.menus = () => root.render(<>{menu("c1", true)}{menu("c2", false)}</>)
qa.import = () => root.render(<CodevalancheConversationImportDialog workspaceId="w1" workspaceName="Shop" onClose={() => root.render(null)}/>)
qa.menus()
`
const outside: Plugin = { name: "outside", setup(build) {
  build.onResolve({ filter: /^next\/(navigation|dynamic|link)$/ }, ({ path }) => ({ path, namespace: "next" }))
  build.onLoad({ filter: /.*/, namespace: "next" }, ({ path }) => ({ loader: "jsx", resolveDir: process.cwd(), contents: path === "next/navigation"
    ? "export const useRouter = () => window.qa.router, usePathname = () => '/studio', useSearchParams = () => new URLSearchParams(location.search)"
    : path === "next/link" ? "export default props => <a {...props}/>" : "export default () => () => null" }))
  build.onLoad({ filter: /conversationTransferClient\.ts$/ }, () => ({ loader: "ts", contents: `
    const result = { conversationId: "c7", total: 1, pending: 0, imported: 1, createdConversation: true }
    export const createConversationTransfer = () => ({ preview: async () => ({
      preview: { title: "Old chat", total: 1, pending: 1, messages: [], willCreateConversation: true }, commit: async () => result }) })` }))
} }
const app = (run: (page: Page) => Promise<void>) => () => mixPage(fixture, run, [outside])
const seen = (page: Page) => page.evaluate("[qa.asked, qa.writes.length, qa.went]")

test("Fork, Archive and Delete ask about unfinished work before they change anything", chromeOnly, app(async page => {
  const pick = async (chat: string, item: string, confirm?: string) => {
    await page.getByRole("button", { name: "Menu " + chat }).click()
    await page.getByRole("menuitem", { name: item, exact: true }).click()
    if (confirm) await page.getByRole("dialog").or(page.getByRole("alertdialog")).getByRole("button", { name: confirm, exact: true }).click()
  }
  await pick("c1", "Fork chat")
  assert.deepEqual(await seen(page), [1, 0, []])
  await pick("c1", "Archive chat", "Archive")
  await page.getByRole("dialog").or(page.getByRole("alertdialog")).waitFor({ state: "detached" })
  assert.deepEqual(await seen(page), [2, 0, []])
  await pick("c1", "Delete chat", "Delete")
  await page.getByRole("dialog").or(page.getByRole("alertdialog")).waitFor({ state: "detached" })
  assert.deepEqual(await seen(page), [3, 0, []])
  // Another conversation can go away without a question: the one on screen stays.
  await pick("c2", "Archive chat", "Archive")
  await page.waitForFunction("qa.writes.length === 1")
  assert.equal(await page.evaluate("qa.asked"), 3)
}))

test("a conversation made by a sync or an import opens only when unfinished work lets go", chromeOnly, app(async page => {
  await page.evaluate("qa.sync()")
  assert.deepEqual(await seen(page), [1, 0, []])
  const bring = async () => {
    await page.evaluate("qa.import()")
    await page.locator('input[type="file"]').setInputFiles({ name: "chat.json", mimeType: "application/json", buffer: Buffer.from("{}") })
    await page.getByRole("dialog").getByRole("button", { name: "Import", exact: true }).click()
    await page.getByRole("dialog").getByRole("button", { name: /open/i }).click()
    await page.getByRole("dialog").waitFor({ state: "detached" })
  }
  await bring()
  assert.deepEqual(await seen(page), [2, 0, []])
  await page.evaluate("qa.unfinished = false")
  await bring()
  await page.evaluate("qa.sync()")
  const went = await page.evaluate<string[]>("qa.went")
  assert.deepEqual(went.map(href => new URL(href, "http://x").searchParams.get("conversationId")), ["c7", "c9"])
}))

test("a pull request card asks about unfinished work before it opens its conversation", chromeOnly, async t => {
  const script = await bundleGitPanel(`
    import { createRoot } from "react-dom/client"
    import { CodevalancheStudioGitPullRequestsPanel } from "@/app/studio/_components/CodevalancheStudioGitPullRequestsPanel"
    import { registerStudioMixProtection } from "@/app/studio/_components/codevalancheStudioMixProtection"
    window.asked = 0; window.unfinished = true
    registerStudioMixProtection(() => window.unfinished ? "Discard edits?" : null, () => { window.asked++; return true })
    createRoot(document.getElementById("root")).render(<CodevalancheStudioGitPullRequestsPanel workspaceId="demo" conversationId="chat"/>)`)
  const row = { number: 1, title: "Change 1", state: "open", draft: false, url: "https://example.invalid/pull/1", authorLogin: "dev", headRefName: "feature-1", baseRefName: "main",
    createdAtIso: "2026-01-01T00:00:00Z", updatedAtIso: "2026-01-01T00:00:00Z", labels: [] }
  const detail = { ...row, baseSha: "b".repeat(40), headSha: "a".repeat(40), body: "", mergeability: "mergeable", reviewDecision: "none", additions: 1, deletions: 0, changedFiles: 1, commitCount: 1,
    checks: { rollup: "failing", total: 1, passing: 0, failing: 1, pending: 0, skipped: 0, neutral: 0,
      checks: [{ name: "build", state: "failure", bucket: "failing", detailsUrl: null, startedAtIso: null, completedAtIso: null, workflowName: null }] }, reviewComments: [] }
  const watch = { active: true, conversationId: "other", lastTickAt: null, lastPlan: null, pendingFix: { fixKey: "k", prompt: "Fix it", acknowledgedAt: null }, merged: null, lastError: null }
  const { page, errors } = await mountGitPanel(await launchGitPanelBrowser(t), script, ({ path }) =>
    path.endsWith("/watch") ? { body: { ok: true, watch } }
      : path.endsWith("/pull-requests/1") ? { body: { ok: true, pullRequest: detail } }
        : path.endsWith("/pull-requests") ? { body: { ok: true, state: "open", count: 1, pullRequests: [row] } }
          : { status: 404, body: { ok: false } })
  const state = () => page.evaluate(() => [Reflect.get(window, "asked"), (Reflect.get(window, "went") ?? []).length])
  await page.getByTestId("git-pull-request-1").getByRole("button").first().click()
  const open = page.getByTestId("git-pull-request-watch-handover").getByRole("button").first()
  await open.click()
  assert.deepEqual(await state(), [1, 0])
  await page.getByTestId("git-pull-request-ask-agent").click()
  assert.deepEqual(await state(), [2, 0])
  await page.evaluate(() => Reflect.set(window, "unfinished", false))
  await open.click()
  assert.deepEqual(await state(), [2, 1])
  assert.deepEqual(errors, [])
})

test("the mouse's Back and Forward buttons and their keys ask about unfinished work", chromeOnly, () => mixPage(`
import { createRoot } from "react-dom/client"
import { registerStudioMixProtection } from "./app/studio/_components/codevalancheStudioMixProtection.ts"
import { useStudioHistoryButtons } from "./app/studio/_components/useStudioHistoryButtons.ts"
const qa = window.qa = { asked: 0, unfinished: true,
  press: button => !document.body.dispatchEvent(new MouseEvent("mouseup", { button, bubbles: true, cancelable: true })),
  key: (key, keys) => !document.body.dispatchEvent(new KeyboardEvent("keydown", { key, ...keys, bubbles: true, cancelable: true })) }
registerStudioMixProtection(() => qa.unfinished ? "Discard edits?" : null, () => { qa.asked++; return true })
function Shell() { useStudioHistoryButtons(); return <p>Studio</p> }
createRoot(document.getElementById("app")).render(<Shell/>)`, async page => {
  await page.getByText("Studio").waitFor()
  assert.deepEqual(await page.evaluate("[3, 4, 0].map(qa.press).concat(qa.asked)"), [true, true, false, 2])
  assert.deepEqual(await page.evaluate(`Object.defineProperty(navigator, "platform", { value: "Win32", configurable: true }),
    [qa.key("ArrowLeft", { altKey: true }), qa.key("ArrowRight", { altKey: true }), qa.key("BrowserBack"), qa.asked]`), [true, true, true, 5])
  assert.deepEqual(await page.evaluate(`[qa.key("ArrowLeft"), qa.key("ArrowLeft", { altKey: true, shiftKey: true }), qa.key("ArrowUp", { altKey: true }), qa.asked]`), [false, false, false, 5])
  // A terminal and a tab that moves answer the arrow themselves; the Back key leaves from there too. Home does not move.
  assert.deepEqual(await page.evaluate(`["xterm", "tab", "home"].map(name => { const place = document.body.appendChild(document.createElement("div")); place.className = name === "xterm" ? name : "cv-tab-main"; place.toggleAttribute("data-tab-moves", name === "tab")
    const press = (key, altKey) => !place.appendChild(document.createElement("button")).dispatchEvent(new KeyboardEvent("keydown", { key, altKey, bubbles: true, cancelable: true }))
    return [press("ArrowLeft", true), press("BrowserBack", false), qa.asked] })`), [[false, true, 6], [false, true, 7], [true, true, 9]])
  // On a Mac the same press moves the caret by a word.
  assert.deepEqual(await page.evaluate(`Object.defineProperty(navigator, "platform", { value: "MacIntel" }), [qa.key("ArrowLeft", { altKey: true }), qa.asked]`), [false, 9])
  assert.deepEqual(await page.evaluate("qa.unfinished = false, [qa.press(3), qa.key('BrowserBack')]"), [false, false])
}))
