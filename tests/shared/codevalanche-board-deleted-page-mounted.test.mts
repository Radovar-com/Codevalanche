import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { settled } from "../_helpers/codevalancheSettledPage.mts"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const frame = (pageId: string, x: number) => ({ pageId, version: 1, name: pageId, x, y: 0, width: 90, height: 60, locked: false })

/** A project that refuses a board holding a page it no longer has, as the real one does. */
async function openBoard(t: TestContext) {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { useStudioBoard } from "@/app/studio/_components/useStudioBoard"
      const first = ${JSON.stringify({ boardId: "b1", title: "Landing", version: 1, notes: [], chosen: null, frames: [frame("p1", 0), frame("p2", 100)] })}
      const store = window.store = { board: first, pages: ["p1", "p2"], conflict: false, saves: 0 }
      const answer = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })
      window.fetch = async (url, init) => {
        if (init?.method !== "POST") return answer({ ok: true, workspaceId: "ws1", board: store.board, versions: [1] })
        store.saves++
        const { board } = JSON.parse(init.body)
        if (board.frames.some(f => !store.pages.includes(f.pageId))) return answer({ ok: false, code: "page_not_found" }, 404)
        if (board.version !== store.board.version) return answer({ ok: false, code: "board_version_conflict" }, 409)
        store.board = { ...board, boardId: "b1", version: board.version + 1, frames: board.frames.map(f => ({ ...f, version: 1 })) }
        return answer({ ok: true, workspaceId: "ws1", board: store.board })
      }
      function App() {
        const file = window.file = useStudioBoard("ws1", "b1", first, () => {})
        return <output>{JSON.stringify([file.board.frames.map(f => f.pageId + "@" + f.x), file.error, file.canUndo])}</output>
      }
      createRoot(document.getElementById("root")).render(<App />)
      window.__ready = true
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  }))
  const run = async (code: string) => { await page.evaluate(code + ";0"); await settled(page) }
  const shows = async (value: unknown[]) => assert.equal(await page.locator("output").textContent(), JSON.stringify(value))
  const move = (x: number) => run(`file.change({...file.board,frames:file.board.frames.map(f=>f.pageId==="p1"?{...f,x:${x}}:f)})`)
  await settled(page)
  return { page, errors, run, shows, move }
}
/** Deleting a page takes its frame out of the board without a new board version. */
const deletePage = `store.pages=["p1"];store.board={...store.board,frames:store.board.frames.filter(f=>f.pageId==="p1")}`

test("after a page on the board is deleted, Undo cannot bring its frame back and block the board", async t => {
  const { errors, run, shows, move } = await openBoard(t)
  await move(30)
  await shows([["p1@30", "p2@100"], null, true])
  await run(deletePage)
  await run("file.reload()")
  await shows([["p1@30"], null, false])
  await run("file.undo()")
  await shows([["p1@30"], null, false])
  await move(50)
  await shows([["p1@50"], null, true])
  assert.deepEqual(errors, [])
})

test("Retry after a refusal that can never pass shows the board as the project has it", async t => {
  const { run, shows, move } = await openBoard(t)
  await run(deletePage)
  await move(30)
  await shows([["p1@30", "p2@100"], "studio.artifacts.pageMissing", true])
  await run("file.retry()")
  await shows([["p1@0"], null, false])
  await move(40)
  await shows([["p1@40"], null, true])
  await run("store.board={...store.board,version:9,title:'Other window'}")
  await move(60)
  // A newer version is no such refusal: the move goes on top of it, and both edits stay.
  await shows([["p1@60"], null, false])
  await run("if(store.board.title!=='Other window'||store.board.frames[0].x!==60)throw Error('an edit was lost')")
  await move(70)
  await shows([["p1@70"], null, true])
})

test("Retry after a save that only failed on the way still sends the same change", async t => {
  const { run, shows, move } = await openBoard(t)
  await run("window.real=fetch;window.fetch=async(url,init)=>init?.method==='POST'?new Response('{}',{status:500}):real(url,init)")
  await move(30)
  await shows([["p1@30", "p2@100"], "studio.artifacts.saveFailure", true])
  await run("window.fetch=real;file.retry()")
  await shows([["p1@30", "p2@100"], null, true])
})
