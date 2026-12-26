import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

// The real board and its save hook. Only the engine answers are played here, as in
// desktop/native/rust/codevalanche-projects/src/pages_boards.rs: `History::base` refuses an old
// version with 409 board_version_conflict, a repeated request id returns the saved board, and
// pages_boards_store.rs `commit` refuses a page over the project's limit with 400 invalid_publication / board_batch.
async function openBoard(t: Parameters<typeof openCodevalancheChromiumBundle>[0]) {
  return openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioBoard} from "@/app/studio/_components/CodevalancheStudioBoard"
      const note=(id,text,x)=>({id,kind:"note",text,x,y:0})
      const engine=window.engine={board:{boardId:"b1",title:"Landing",version:1,frames:[],notes:[note("n1","first",0),note("n2","second",260)],chosen:null},
        posts:[],offline:false,seen:{}}
      const json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json"}})
      window.fetch=async(url,init)=>{
        const saved=()=>json(200,{ok:true,workspaceId:"shop",board:engine.board,versions:Array.from({length:engine.board.version},(_,i)=>i+1)})
        if((init?.method??"GET")==="GET")return saved()
        const body=JSON.parse(init.body)
        engine.posts.push(body)
        if(engine.offline)throw new TypeError("Failed to fetch")
        if(body.createPage)return json(400,{ok:false,code:"invalid_publication",error:"A board batch allows 8 MiB total and must fit the project's page limit.",pageIssue:"board_batch"})
        if(engine.seen[body.requestId])return saved()
        if(body.board.version!==engine.board.version)return json(409,{ok:false,code:"board_version_conflict",error:"Read this board again with codevalanche_board_read and use base_version "+engine.board.version+"."})
        engine.seen[body.requestId]=true
        engine.board={...body.board,version:engine.board.version+1}
        return saved()
      }
      const refresh=()=>{}
      createRoot(document.getElementById("root")).render(<div style={{display:"flex",height:600}}>
        <CodevalancheStudioBoard workspaceId="shop" conversationId={null} boardId="b1" refresh={refresh}/></div>)
      window.__ready=true
    `,
  }))
}
type Opened = Awaited<ReturnType<typeof openBoard>>["page"]
const notes = (page: Opened) => page.locator("[data-board-note]").evaluateAll(nodes => nodes.map(node => (node as HTMLTextAreaElement).value))
const saved = (page: Opened) => page.evaluate(() => (window as any).engine.board.notes.map((n: { text: string }) => n.text))
const waitSaved = (page: Opened, texts: string[]) => page.waitForFunction(want =>
  JSON.stringify((window as any).engine.board.notes.map((n: { text: string }) => n.text)) === want, JSON.stringify(texts), { timeout: 5000 })
async function write(page: Opened, id: string, text: string) {
  const field = page.locator(`[data-board-note="${id}"]`)
  await field.fill(text)
  await field.blur()
}

test("a refused new frame does not hold the rest of the board back", async t => {
  const { page } = await openBoard(t)
  await page.getByRole("button", { name: "Add frame" }).click()
  await page.getByRole("menuitem", { name: /390/ }).click()
  const banner = page.getByRole("button", { name: "Retry" })
  await banner.waitFor()
  await write(page, "n1", "goes on")
  await waitSaved(page, ["goes on", "second"])
  await banner.waitFor({ state: "detached", timeout: 5000 })
  assert.equal(await page.evaluate(() => (window as any).engine.posts.filter((post: { createPage?: unknown }) => post.createPage).length), 1, "the refused frame is not asked for again")
})

test("Retry after a refused new frame only puts the message away", async t => {
  const { page } = await openBoard(t)
  await page.getByRole("button", { name: "Add frame" }).click()
  await page.getByRole("menuitem", { name: /390/ }).click()
  const banner = page.getByRole("button", { name: "Retry" })
  await banner.click()
  await banner.waitFor({ state: "detached", timeout: 5000 })
  assert.equal(await page.evaluate(() => (window as any).engine.posts.length), 1, "the refused frame is not asked for again")
  await write(page, "n2", "still editable")
  await waitSaved(page, ["first", "still editable"])
})

test("a note written while an earlier change waits for Retry is saved with it", async t => {
  const { page } = await openBoard(t)
  await page.locator('[data-board-note="n1"]').waitFor()
  await page.evaluate(() => { (window as any).engine.offline = true })
  await write(page, "n1", "one")
  const retry = page.getByRole("button", { name: "Retry" })
  await retry.waitFor()
  await write(page, "n2", "two")
  await page.evaluate(() => { (window as any).engine.offline = false })
  await retry.click()
  await retry.waitFor({ state: "detached" })
  assert.deepEqual(await notes(page), ["one", "two"])
  await waitSaved(page, ["one", "two"])
})

test("a change that could not be sent is still sent by Retry", async t => {
  const { page } = await openBoard(t)
  await page.locator('[data-board-note="n1"]').waitFor()
  await page.evaluate(() => { (window as any).engine.offline = true })
  await write(page, "n1", "kept while offline")
  const retry = page.getByRole("button", { name: "Retry" })
  await retry.waitFor()
  assert.deepEqual(await notes(page), ["kept while offline", "second"])
  await page.evaluate(() => { (window as any).engine.offline = false })
  await retry.click()
  await waitSaved(page, ["kept while offline", "second"])
  await retry.waitFor({ state: "detached" })
  assert.deepEqual(await saved(page), await notes(page))
})
