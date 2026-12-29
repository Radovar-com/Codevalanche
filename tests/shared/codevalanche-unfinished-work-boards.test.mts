import type { Page } from "@playwright/test"
import type { Plugin } from "esbuild"
import assert from "node:assert/strict"
import test from "node:test"
import { astra56SidebarInput } from "../_helpers/astra56SidebarFixture.mts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { chromeOnly, mixPage } from "../helpers/mixBrowser.mts"

// The real Pages board and the real way Arcade goes to a conversation, over a conversation with unfinished work.
const fixture = `
import { useState } from "react"
import { createRoot } from "react-dom/client"
import { openCodevalancheStudioNewProject } from "./app/studio/_components/codevalancheStudioNewProjectDoor.ts"
import { CodevalancheStudioSidebarOverlays } from "./app/studio/_components/CodevalancheStudioSidebarOverlays.tsx"
import { arcadePlaces } from "./app/studio/_components/codevalancheArcadePlaces.ts"
import { useArcadeStudio } from "./app/studio/_components/codevalancheArcadeEntry.ts"
import { registerStudioMixProtection } from "./app/studio/_components/codevalancheStudioMixProtection.ts"
import { showCodevalancheStudioHomeBoard } from "./app/studio/_components/codevalancheStudioHomeBoardsStore.ts"
import { takeStudioVideoOpen } from "./app/studio/_components/codevalancheStudioVideoOpen.ts"
import { projectStore } from "./app/studio/_components/video/storage.ts"
import { init } from "./lib/desktop/video/model.ts"
window.codevalancheDesktop = { enabled: true, platform: "win32" }
const projects = ["shop", "api"].map(id => ({ id, name: id, tenantId: "t", ownerId: "u", rootDir: "C:/" + id, createdAt: "2026-12-01T00:00:00Z" }))
const chats = { shop: [{ id: "c1", title: "One" }, { id: "c2", title: "Two" }], api: [{ id: "c3", title: "Three" }] }
const qa = window.qa = { went: [], posts: 0, asked: 0, unfinished: true, take: takeStudioVideoOpen,
  board: () => JSON.parse(sessionStorage.getItem(Object.keys(sessionStorage).find(key => sessionStorage.getItem(key).includes('"board"')))).board }
registerStudioMixProtection(() => qa.unfinished ? "Discard edits?" : null, () => { qa.asked++; return true })
window.fetch = async (url, init) => {
  if (init?.method === "POST" && String(url).includes("/conversations")) { qa.posts++; return Response.json({ ok: true, conversation: { id: "made", workspaceId: "shop", title: "x", archived: false, createdAt: "2026-12-28T00:00:00Z", updatedAt: "2026-12-28T00:00:00Z" } }) }
  const workspaceId = String(url).split("/workspaces/")[1]?.split("/")[0]
  const page = { pageId: "p", title: "Report", latestVersion: 1, kind: "html", supported: true, createdAt: "2026-12-20T00:00:00Z", createdBy: { agent: "codex", conversationId: "c3" } }
  return Response.json({ ok: true, workspaceId, documents: [], boards: [], pages: workspaceId === "api" ? [page] : [] })
}
const router = { push: href => qa.went.push(href), refresh() {} }
function Arcade() { const studio = useArcadeStudio(); qa.arcade = studio && arcadePlaces(studio); return null }
const slot = document.createElement("div"); slot.id = "codevalanche-studio-board-slot"; document.body.append(slot)
qa.start = async () => {
  await projectStore(JSON.stringify(["t", "u", "shop", "C:/shop", "c2"])).save({ name: "Trailer", file: new File(["movie"], "a.mp4", { type: "video/mp4" }), history: init(8000, "tiktok"), activePlatform: "tiktok", marker: 0 })
  showCodevalancheStudioHomeBoard("pages")
  const found = [["shop", "c1", "Here"], ["shop", "c2", "Beside"], ["api", "c3", "Far"]].map(([project, id, title], index) => ({ index, key: id,
    item: { workspace: projects.find(item => item.id === project), conversation: { id, title, updatedAt: "2026-12-28T00:00:00Z" } } }))
  function Overlays(props) {
    const [open, setOpen] = useState(null)
    qa.show = setOpen
    return <CodevalancheStudioSidebarOverlays {...props} pagesBoardOpen={!open} searchOpen={open === "search"} automationsOpen={open === "automations"} automationsBoardOpen={open === "board"}
      closeStudioOverlay={() => setOpen(null)} setSimpleOverlayOpen={(_, next) => { if (!next) setOpen(null) }}
      conversationSearchResults={found.map(row => row.item)} searchResultsWindow={{ rows: found, window: {}, contentProps: {}, measureRow: () => () => {} }}/>
  }
  qa.newProject = () => openCodevalancheStudioNewProject(() => qa.went.push("new project"))
  createRoot(document.getElementById("app")).render(<><Arcade/><Overlays newBarEnabled archivedProjects={{}} workspaces={projects} projectWorkspaces={projects}
    selectedWorkspace={projects[0]} selectedConversationId="c1" router={router} navigateToProjectLanding={async id => { qa.went.push(id) }} canonicalConversationsForWorkspace={id => chats[id]}
    searchQuery=""
    projectPendingRename={null} projectRenameValue="" projectPendingRemoval={null} projectPendingArchive={null} archivedPendingDelete={null}/></>)
}
qa.again = () => showCodevalancheStudioHomeBoard("pages")
`
const next: Plugin = { name: "next", setup(build) {
  build.onResolve({ filter: /^next\/(dynamic|link)$/ }, ({ path }) => ({ path, namespace: "next" }))
  build.onLoad({ filter: /.*/, namespace: "next" }, ({ path }) => ({ loader: "jsx", resolveDir: process.cwd(), contents: path === "next/link"
    ? `export default ({ children, href, scroll, onNavigate, onClick, ...rest }) => <a {...rest} href={href} onClick={event => {
        onClick?.(event); if (!event.defaultPrevented) { event.preventDefault(); window.qa.went.push(href) } }}>{children}</a>`
    : `import { lazy, Suspense } from "react"
       export default load => { const Part = lazy(() => load().then(found => ({ default: found.default ?? found }))); return props => <Suspense><Part {...props}/></Suspense> }` }))
  // The two Automations screens, down to the one press that opens a run's conversation.
  build.onLoad({ filter: /CodevalancheStudioAutomationsDialog\.tsx$/ }, () => ({ loader: "jsx", resolveDir: process.cwd(), contents:
    `export const CodevalancheStudioAutomationsBoard = Runs, CodevalancheStudioAutomationsDialog = Runs
     function Runs({ onOpenConversation }) { return ["c1", "c2"].map(id =>
      <button key={id} data-testid={"run-" + id} onClick={() => onOpenConversation({ workspaceId: "shop", conversationId: id })}>{id}</button>) }` }))
} }
const studio = (run: (page: Page) => Promise<void>) => () => mixPage(fixture, async page => {
  await page.evaluate("qa.start()")
  await page.locator('[data-testid="board-page"]').nth(1).waitFor()
  await run(page)
}, [next])
const held = async (page: Page, asked: number) => {
  assert.deepEqual(await page.evaluate("[qa.went, qa.posts, qa.asked, qa.board()]"), [[], 0, asked, null])
  await page.evaluate("qa.again()")
}

test("Pages asks about unfinished work before it goes to another conversation or makes one", chromeOnly, studio(async page => {
  const video = page.locator('[data-testid="board-page"][data-kind="video"]'), report = page.locator('[data-testid="board-page"][data-kind="page"]')
  await video.click()
  await held(page, 1)
  assert.equal(await page.evaluate("qa.take('shop', 'c2')"), null)
  await report.click()
  await held(page, 2)
  await page.getByTestId("board-new").click()
  await page.getByTestId("new-video-tiktok").click()
  await page.getByTestId("new-video-start").click()
  await held(page, 3)
  await page.evaluate("qa.unfinished = false")
  await page.getByTestId("new-video-start").click()
  await page.waitForFunction("qa.went.length === 1")
  assert.match(await page.evaluate<string>("qa.went[0]"), /made/)
}))

test("Arcade asks about unfinished work before it goes to another conversation or makes one", chromeOnly, studio(async page => {
  assert.equal(await page.evaluate(`qa.arcade.mayOpen('["shop","c1"]')`), true)
  assert.equal(await page.evaluate("qa.asked"), 0)
  assert.equal(await page.evaluate(`qa.arcade.mayOpen('["shop","c2"]')`), false)
  await held(page, 1)
  assert.equal(await page.evaluate(`qa.arcade.mayOpen('["shop"]')`), false)
  await held(page, 2)
  await page.evaluate("qa.unfinished = false")
  assert.equal(await page.evaluate(`qa.arcade.mayOpen('["shop","c2"]') && qa.arcade.reveal('["shop","c2"]')`), true)
  assert.match(await page.evaluate<string>("qa.went[0]"), /c2/)
}))

test("search asks about unfinished work before it goes to another conversation", chromeOnly, studio(async page => {
  const result = (index: number) => page.locator(`[data-search-result="${index}"]`)
  for (const [index, asked] of [[1, 1], [2, 2]]) {
    await page.evaluate("qa.show('search')")
    await result(index).click()
    await result(index).waitFor({ state: "detached" })
    await held(page, asked)
  }
  await page.evaluate("qa.show('search')")
  await result(0).click()
  assert.equal(await page.evaluate("qa.asked"), 2)
  await page.evaluate("qa.unfinished = false; qa.show('search')")
  await result(2).click()
  assert.match(await page.evaluate<string>("qa.went.at(-1)"), /c3/)
}))

test("Automations asks about unfinished work before it opens a run's conversation", chromeOnly, studio(async page => {
  for (const [screen, asked] of [["automations", 1], ["board", 2]] as const) {
    await page.evaluate(`qa.show('${screen}')`)
    await page.getByTestId("run-c2").click()
    await page.getByTestId("run-c2").waitFor({ state: "detached" })
    await held(page, asked)
  }
  await page.evaluate("qa.show('automations')")
  await page.getByTestId("run-c1").click()
  assert.equal(await page.evaluate("qa.asked"), 2)
  await page.evaluate("qa.unfinished = false")
  await page.getByTestId("run-c2").click()
  assert.match(await page.evaluate<string>("qa.went.at(-1)"), /c2/)
}))

test("New project asks about unfinished work before its window opens", chromeOnly, studio(async page => {
  await page.evaluate("qa.newProject()")
  await held(page, 1)
  await page.evaluate("qa.unfinished = false; qa.newProject()")
  assert.deepEqual(await page.evaluate("qa.went"), ["new project"])
}))

test("the sidebar asks about unfinished work before a new task, here or in another project", chromeOnly, async t => {
  const input = astra56SidebarInput({ count: 40 })
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ ...input, entry: `
    import { registerStudioMixProtection } from '@/app/studio/_components/codevalancheStudioMixProtection.ts';
    localStorage.setItem('codevalanche-studio:new-bar:v1','0');
    window.asked=0;window.unfinished=true;
    registerStudioMixProtection(()=>window.unfinished?'Discard edits?':null,()=>{window.asked++;return true});` + input.entry.replace("onNewProject={noop}", "onNewProject={noop} composerDraftStorageSubject={{tenantId:'t',userId:'u'}}") }), { origin: "https://unfinished.test" })
  const seen = () => page.evaluate(() => [Reflect.get(window, "asked"), Reflect.get(window, "__fixture").navigation.length])
  page.setDefaultTimeout(10_000)
  await page.getByText("Conversation 0", { exact: false }).first().waitFor()
  await page.getByTestId("sidebar-new-task").click()
  assert.deepEqual(await seen(), [1, 0])
  await page.getByTestId("sidebar-project-create").nth(3).click()
  await page.getByTestId("sidebar-project-new-conversation").click()
  await page.waitForFunction(() => Reflect.get(window, "asked") === 2)
  assert.deepEqual(await seen(), [2, 0])
  await page.evaluate(() => Reflect.set(window, "unfinished", false))
  await page.getByTestId("sidebar-project-create").nth(3).click()
  await page.getByTestId("sidebar-project-new-conversation").click()
  await page.waitForFunction(() => Reflect.get(window, "__fixture").navigation.length === 1)
  assert.deepEqual(errors, [])
})

test("the sidebar asks about unfinished work before it opens another project", chromeOnly, async t => {
  const input = astra56SidebarInput({ count: 40 })
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ ...input,
    stubsByModule: { ...input.stubsByModule, "app/studio/_components/CodevalancheArcadeLauncher": "exports.CodevalancheArcadeLauncher=()=>null;" }, entry: `
    import { registerStudioMixProtection } from '@/app/studio/_components/codevalancheStudioMixProtection.ts';
    localStorage.setItem('codevalanche-studio:pinned-projects:v1','["folder-3"]');
    window.asked=0;window.unfinished=true;
    registerStudioMixProtection(()=>window.unfinished?'Discard edits?':null,()=>{window.asked++;return true});`
    + input.entry.replace("onNewProject={noop}", "onNewProject={noop} navigationRail={{contextHidden:false}}") }), { origin: "https://unfinished.test" })
  page.setDefaultTimeout(10_000)
  const went = () => page.evaluate(() => Reflect.get(window, "__fixture").navigation)
  await page.getByTestId("studio-navigation-favorite").click()
  await page.waitForFunction(() => Reflect.get(window, "asked") === 1 || Reflect.get(window, "__fixture").navigation.length > 0)
  assert.deepEqual(await went(), [])
  await page.evaluate(() => Reflect.set(window, "unfinished", false))
  await page.getByTestId("studio-navigation-favorite").click()
  await page.waitForFunction(() => Reflect.get(window, "__fixture").navigation.length === 1)
  assert.match((await went())[0], /workspaceId=folder-3/)
  assert.deepEqual(errors, [])
})

test("a conversation row in the sidebar asks with the question in sight", chromeOnly, async t => {
  const input = astra56SidebarInput({ count: 40 })
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ ...input, entry: `
    import { registerStudioMixProtection } from '@/app/studio/_components/codevalancheStudioMixProtection.ts';
    import { showCodevalancheStudioHomeBoard } from '@/app/studio/_components/codevalancheStudioHomeBoardsStore.ts';
    localStorage.setItem('codevalanche-studio:new-bar:v1','0');
    window.asked=0;window.board=()=>showCodevalancheStudioHomeBoard('pages');
    window.seen=()=>[window.asked,JSON.parse(sessionStorage.getItem('codevalanche-studio:home-boards:v1')).board];
    registerStudioMixProtection(()=>'Discard edits?',()=>{window.asked++;return true});` + input.entry }), { origin: "https://unfinished.test" })
  page.setDefaultTimeout(10_000)
  const row = page.locator("a[data-codevalanche-sidebar-row]").nth(2)
  await row.waitFor()
  await page.evaluate("window.board()")
  await row.click()
  assert.deepEqual(await page.evaluate("window.seen()"), [1, null])
  assert.deepEqual(errors, [])
})
