import type { Page } from "@playwright/test"
import type { Plugin } from "esbuild"
import assert from "node:assert/strict"
import test from "node:test"
import { chromeOnly, mixPage } from "../helpers/mixBrowser.mts"

// One project window made of the real pieces: Pages, the conversation's cards, the message box offer and the editor.
const studio = `
import { useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { CodevalancheStudioPagesBoard } from "./app/studio/_components/CodevalancheStudioPagesBoard.tsx"
import { CodevalancheStudioPaneMix, StudioMixGate, useStudioPaneMix } from "./app/studio/_components/CodevalancheStudioPaneMix.tsx"
import { CodevalancheStudioConversationVideos, useStudioVideoOffer } from "./app/studio/_components/CodevalancheStudioConversationVideo.tsx"
import { CodevalancheStudioPaneBar } from "./app/studio/_components/CodevalancheStudioPaneBar.tsx"
import { writeCodevalancheStudioProjectSetup } from "./app/studio/_components/codevalancheStudioProjectKind.ts"
import { projectStore } from "./app/studio/_components/video/storage.ts"
import { init } from "./lib/desktop/video/model.ts"
window.codevalancheDesktop = { enabled: true, platform: "win32" }
const projects = ["shop", "api"].map(id => ({ id, name: id === "shop" ? "Shop" : "API", tenantId: "t", ownerId: "u", rootDir: "C:/" + id, createdAt: "2026-12-01T00:00:00Z" }))
const chats = { shop: [{ id: "c1", title: "Trailer" }], api: [{ id: "c2", title: "Server" }] }
const qa = window.qa = { setup: writeCodevalancheStudioProjectSetup, at: null, sent: [], posts: [], deleted: [],
  scope: (id, chat) => JSON.stringify(["t", "u", id, "C:/" + id, chat]),
  old: (id, chat) => projectStore(qa.scope(id, chat)).save({ name: "Old one", file: new File(["movie"], "old.mp4", { type: "video/mp4" }), history: init(8000, "youtube"), activePlatform: "youtube", marker: 0 }),
  formats: async (id, chat) => { const store = projectStore(qa.scope(id, chat)); return Promise.all((await store.list()).map(async row => (await store.open(row.id)).activePlatform)) } }
window.fetch = async (url, init) => {
  if (init?.method === "POST") {
    qa.posts.push([String(url), JSON.parse(init.body).title])
    const workspaceId = String(url).split("/workspaces/")[1].split("/")[0]
    return Response.json({ ok: true, conversation: { id: "made", workspaceId, title: "New video", archived: false, createdAt: "2026-12-28T00:00:00Z", updatedAt: "2026-12-28T00:00:00Z" } })
  }
  const workspaceId = String(url).split("/workspaces/")[1].split("/")[0]
  if (String(url).includes("/conversations")) return Response.json({ ok: true, conversations: chats[workspaceId].map(row => ({ ...row, workspaceId, archived: false })) })
  return Response.json({ ok: true, workspaceId, documents: [], pages: [], boards: [] })
}
function Conversation({ workspaceId, conversationId }) {
  const mix = useStudioPaneMix({ workspace: { id: workspaceId, rootDir: "C:/" + workspaceId, lifecycle: "active" }, tenantId: "t", userId: "u", conversationId, busy: false })
  return <StudioMixGate.Provider value={mix.gate}>
    <CodevalancheStudioConversationVideos conversationId={conversationId}><p>Nothing yet</p></CodevalancheStudioConversationVideos>
    <Box conversationId={conversationId}/>
    <CodevalancheStudioPaneBar selectedWorkspaceId={workspaceId} mix={mix.rail} presentKinds={[]} openKinds={[]} badges={{ changedFileCount: 0, terminalBusy: false, sideChatUnread: false }} onToggle={() => {}}/>
    <CodevalancheStudioPaneMix mix={mix} workspaceId={workspaceId} conversationId={conversationId} addToChat={() => {}} entries={[]} selection={{}}/>
  </StudioMixGate.Provider>
}
function Box({ conversationId }) {
  const offer = useStudioVideoOffer(conversationId, files => qa.sent.push(...Array.from(files, file => file.name)))
  qa.large = offer.addLarge
  return <>{offer.chip}<input type="file" multiple data-testid="box" onChange={event => offer.add(event.target.files)}/></>
}
function App() {
  const [at, go] = useState(null)
  useEffect(() => { qa.at = at; qa.go = go })
  return at ? <Conversation key={at.join("/")} workspaceId={at[0]} conversationId={at[1]}/>
    : <CodevalancheStudioPagesBoard projects={projects} conversationsForWorkspace={id => chats[id].filter(row => !qa.deleted.includes(row.id))}
        mayOpenConversation={() => true} onOpenConversation={(...next) => go(next)} onOpen={() => {}}/>
}
const slot = document.createElement("div"); slot.id = "codevalanche-studio-board-slot"; document.body.append(slot)
qa.start = () => createRoot(document.getElementById("app")).render(<App/>)
`
const pixel = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
const movie: Plugin = { name: "movie", setup(build) {
  build.onLoad({ filter: /video[\\/]media[\\/]analyze\.ts$/ }, () => ({ loader: "ts", contents: `
    export class ClipMediaError extends Error {}
    export const analyze = async () => ({ duration: 8, width: 640, height: 360, audio: "absent", pauses: [], thumbnails: [{ time: 0, url: ${JSON.stringify(pixel)} }] })` }))
} }
const take = { name: "take.mp4", mimeType: "video/mp4", buffer: Buffer.from("movie") }
const app = (run: (page: Page) => Promise<void>, before = "") => () => mixPage(studio, async page => {
  if (before) await page.evaluate(before)
  await page.evaluate("qa.start()")
  await page.waitForFunction("!!qa.go")
  await run(page)
}, [movie])

async function save(page: Page) {
  await page.getByTestId("clip-files-input").setInputFiles(take)
  await caption(page)
}
async function caption(page: Page) {
  await page.getByTestId("clip-tab-text").click()
  await page.getByTestId("clip-caption-text").fill("Hello")
  await page.getByTestId("clip-back").click()
  await page.getByTestId("clip-recent").waitFor()
}

test("New video opens the chosen format in a conversation of its own, and Pages leads back to the saved video", chromeOnly, app(async page => {
  await page.getByTestId("board-new").click()
  assert.equal(await page.getByTestId("new-video-start").isDisabled(), true)
  await page.getByTestId("new-video-reels").click()
  await page.getByTestId("new-video-start").click()
  await page.getByTestId("clip-files-input").waitFor({ state: "attached" })
  assert.deepEqual(await page.evaluate("qa.at"), ["shop", "made"])
  assert.equal(await page.evaluate("qa.posts.length"), 1)
  assert.equal(await page.getByTestId("clip-template-reels").getAttribute("aria-pressed"), "true")
  await save(page)
  assert.deepEqual(await page.evaluate("qa.formats('shop', 'made')"), ["reels"])

  await page.evaluate("qa.go(null)")
  const card = page.locator('[data-testid="board-page"][data-kind="video"]')
  await card.waitFor()
  assert.match(await card.innerText(), /9:16[\s\S]*0:08[\s\S]*take[\s\S]*Video · Shop/)
  assert.equal(await card.locator("img").count(), 2)
  await page.getByTestId("board-filter-page").click()
  assert.equal(await card.count(), 0)
  assert.equal(await page.getByTestId("board-new").count(), 1, "the main button stays under every filter")
  await page.getByTestId("board-filter-video").click()
  // Its conversation is not in the lists and the store says it is gone: nothing opens elsewhere.
  await card.click()
  await page.getByText("deleted", { exact: false }).first().waitFor()
  assert.equal(await page.evaluate("qa.at"), null)
}))

test("a video opens from Pages and from its conversation, and only there", chromeOnly, app(async page => {
  await page.evaluate("qa.go(['shop', 'c1'])")
  await page.getByText("Nothing yet").waitFor()
  await page.getByTestId("box").setInputFiles([take, { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("a") }])
  assert.deepEqual(await page.evaluate("qa.sent"), ["notes.txt"])
  await page.getByTestId("video-offer-dismiss").click()
  assert.equal(await page.getByTestId("video-offer").count(), 0)
  await page.getByTestId("box").setInputFiles([])
  await page.getByTestId("box").setInputFiles([take])
  await page.getByTestId("video-offer-edit").click()
  await caption(page)

  await page.evaluate("qa.go(null)")
  await page.locator('[data-testid="board-page"][data-kind="video"]').click()
  await page.getByTestId("clip-tab-text").waitFor()
  assert.deepEqual(await page.evaluate("qa.at"), ["shop", "c1"])
  await page.getByRole("button", { name: "Close", exact: true }).click()
  await page.getByTestId("conversation-video").click()
  await page.getByTestId("clip-tab-text").waitFor()
  await page.getByRole("button", { name: "Close", exact: true }).click()
  await page.evaluate("qa.go(['api', 'c2'])")
  await page.getByText("Nothing yet").waitFor()
  assert.equal(await page.getByTestId("conversation-video").count(), 0)
}))

test("videos saved before Pages knew them are found, also the ones made before the first message", chromeOnly, app(async page => {
  const cards = page.locator('[data-testid="board-page"][data-kind="video"]')
  await page.waitForFunction("document.querySelectorAll('[data-kind=video]').length === 2")
  assert.equal(await cards.locator("img").count(), 0, "no file is opened for a picture")
  await cards.filter({ hasText: "API" }).click()
  await page.getByTestId("clip-tab-text").waitFor()
  assert.deepEqual(await page.evaluate("qa.at"), ["api", "draft-new"])
  await page.getByRole("button", { name: "Close", exact: true }).click()
  await page.evaluate("qa.go(null)")
  await cards.filter({ hasText: "API" }).getByText("16:9").waitFor()
}, "Promise.all([qa.old('shop', 'c1'), qa.old('api', 'draft-new')]).then(() => 0)"))

test("the Video tool stays where it was in older projects, and a new code project shows it once it has a video", chromeOnly, app(async page => {
  const tool = page.getByTestId("codevalanche-pane-bar-mix")
  await page.evaluate("qa.go(['api', 'c2'])")
  await page.getByRole("button", { name: "Video", exact: true }).waitFor()
  await page.evaluate("qa.setup('api', { kind: 'code', tools: ['files', 'changes'] })")
  await tool.waitFor({ state: "detached" })
  await page.evaluate("qa.setup('api', { kind: 'video', tools: ['files', 'video'] })")
  await tool.waitFor()
  await page.evaluate("qa.setup('api', { kind: 'code', tools: ['files', 'changes'] })")
  await tool.waitFor({ state: "detached" })
  await page.getByTestId("box").setInputFiles([take])
  await page.getByTestId("video-offer-edit").click()
  await caption(page)
  await page.getByRole("button", { name: "Close", exact: true }).click()
  await page.evaluate("qa.go(['api', 'other'])")
  await tool.waitFor()
}))

test("each video added together keeps its own offer until it is edited or dismissed", chromeOnly, app(async page => {
  await page.evaluate("qa.go(['shop', 'c1'])")
  const add = (...names: string[]) => page.getByTestId("box").setInputFiles(names.map(name => ({ name, mimeType: "", buffer: Buffer.from(name) })))
  const offers = page.getByTestId("video-offer")
  await add("one.mp4", "notes.txt", "two.mov")
  assert.equal(await offers.count(), 2)
  assert.deepEqual(await page.evaluate("qa.sent"), ["notes.txt"])
  await add("three.webm")
  assert.equal(await offers.count(), 3)
  await offers.nth(1).getByTestId("video-offer-dismiss").click()
  await offers.first().getByTestId("video-offer-edit").click()
  await page.getByTestId("clip-tab-text").waitFor()
  assert.equal(await offers.count(), 1)
  assert.match(await offers.innerText(), /three\.webm is a video\.\s+It isn.t sent to the agent\./)
}))

test("a video too large for a message leads to the editor's own file window", chromeOnly, app(async page => {
  await page.evaluate("qa.go(['shop', 'c1'])")
  await page.getByTestId("box").waitFor()
  const MB = 1024 * 1024
  const offered = (name: string, size: number) => page.evaluate(`qa.large(${JSON.stringify({ name, size })})`)
  assert.equal(await offered("notes.pdf", 40 * MB), false)
  assert.equal(await offered("film.mp4", 321 * MB), false)
  assert.equal(await page.getByTestId("video-offer").count(), 0)
  assert.equal(await offered("trip.mov", 40 * MB), true)
  assert.match(await page.getByTestId("video-offer").innerText(), /trip\.mov\s+Too large for a message\. Choose it again in Video\./)
  const choosing = page.waitForEvent("filechooser")
  await page.getByRole("button", { name: "Open in Video" }).click()
  await (await choosing).setFiles(take)
  await page.getByTestId("clip-tab-text").waitFor()
  assert.equal(await page.getByTestId("video-offer").count(), 0)
  // An open montage is put away first, then the window opens the same way.
  await offered("other.mp4", 50 * MB)
  const again = page.waitForEvent("filechooser")
  // Without a pane beside the chat, this editor covers the message box; the press is what counts here.
  await page.getByTestId("clip-tab-text").click()
  await page.getByTestId("video-offer-edit").dispatchEvent("click")
  await again
}))
