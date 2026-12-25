import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { settled } from "../_helpers/codevalancheSettledPage.mts"

const frame = (pageId: string, x: number) => ({ pageId, version: 1, name: pageId, x, y: 0, width: 200, height: 150, locked: false })
const first = { boardId: "b1", title: "Landing", version: 1, chosen: null, frames: [frame("p1", 0), frame("p2", 400)], notes: [] }

test("a drag begun while a refused save is being merged keeps what the other side added", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioBoard as Board } from "@/app/studio/_components/CodevalancheStudioBoard"
      const first=${JSON.stringify(first)}
      const store=window.store={board:first}
      const answer=(v,status=200)=>new Response(JSON.stringify(v),{status,headers:{"content-type":"application/json"}})
      window.fetch=async(url,init)=>{
        if(init?.method!=="POST"){
          if(store.slow){store.waiting=true;await new Promise(r=>{store.release=r});store.waiting=false}
          return answer({ok:true,workspaceId:"ws1",board:store.board,versions:[store.board.version]})
        }
        const {board}=JSON.parse(init.body)
        if(board.version!==store.board.version)return answer({ok:false,code:"board_version_conflict"},409)
        store.board={...board,version:board.version+1,frames:board.frames.map(f=>({...f,version:1}))}
        return answer({ok:true,workspaceId:"ws1",board:store.board})
      }
      const nothing=()=>{}
      createRoot(document.getElementById("root")).render(<div style={{width:1000,height:700,display:"flex"}}><Board workspaceId="ws1" conversationId={null} boardId="b1" seed={first} refresh={nothing}/></div>)
      window.__ready=true
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioPublishedPage": `exports.CodevalancheStudioPublishedPage=()=>null;`,
      "app/studio/_components/CodevalancheStudioPageAskBar": `exports.CodevalancheStudioPageAskBar=()=>null;`,
      "app/studio/_components/CodevalancheStudioArtifactsContext": `exports.useStudioArtifacts=()=>null;`,
      "app/studio/_components/studioBoardFiles": `exports.exportBoard=async()=>{};`,
    },
  }))
  const frames = page.getByTestId("board-frame")
  await frames.nth(1).waitFor()
  await settled(page)
  const at = async (index: number) => { const box = (await frames.nth(index).boundingBox())!; return [box.x + box.width / 2, box.y + box.height / 2] as const }
  // The other side adds a note; this window then moves a frame and is refused.
  await page.evaluate(() => { const s = (window as any).store
    s.board = { ...s.board, version: 2, notes: [{ id: "t1", kind: "note", text: "Theirs", x: 0, y: 300 }] }; s.slow = true })
  let [x, y] = await at(0)
  await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x, y + 60, { steps: 4 }); await page.mouse.up()
  await page.waitForFunction(() => (window as any).store.waiting)
  // The next drag starts before the board is read again and ends after the merge is on screen.
  ;[x, y] = await at(1)
  await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x, y + 40, { steps: 4 })
  await page.evaluate(() => { const s = (window as any).store; s.slow = false; s.release() })
  await page.waitForFunction(() => (window as any).store.board.version === 3)
  await settled(page)
  assert.deepEqual(await page.evaluate(() => (window as any).store.board.notes.map((n: any) => n.text)), ["Theirs"])
  await page.mouse.move(x, y + 90, { steps: 4 }); await page.mouse.up()
  await page.waitForFunction(() => (window as any).store.board.version === 4)
  const saved = await page.evaluate(() => (window as any).store.board)
  assert.deepEqual(saved.notes.map((n: any) => n.text), ["Theirs"])
  assert.ok(saved.frames[0].y > 0 && saved.frames[1].y > 0)
})
