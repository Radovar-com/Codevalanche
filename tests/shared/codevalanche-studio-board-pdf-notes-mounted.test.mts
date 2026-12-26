import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// The real board export. The engine's page picture (`capturePage`, desktop/src-tauri/src/native_route_extensions/artifacts.rs)
// is played with a plain PNG of the asked size; what the export draws is read from the canvas calls it makes.
test("the board PDF carries the whole text of every note, inside the note and inside the sheet", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    entry: `
      import {exportBoard} from "@/app/studio/_components/studioBoardFiles"
      window.fetch=async(url,init)=>{
        const {pageId,version,width,height}=JSON.parse(init.body)
        const canvas=document.createElement("canvas");canvas.width=width;canvas.height=height
        return new Response(JSON.stringify({ok:true,workspaceId:"shop",pageId,version,png:canvas.toDataURL("image/png").split(",")[1]}),{headers:{"content-type":"application/json"}})
      }
      window.drawn=[];window.boxes=[];window.files=[]
      const {fillText,fillRect,getTransform}=CanvasRenderingContext2D.prototype
      CanvasRenderingContext2D.prototype.fillText=function(text,x,y,...rest){
        window.drawn.push({text,x,y,bottom:getTransform.call(this).transformPoint(new DOMPoint(x,y)).y,sheet:this.canvas.height});return fillText.call(this,text,x,y,...rest)}
      CanvasRenderingContext2D.prototype.fillRect=function(x,y,width,height){window.boxes.push({x,y,width,height});return fillRect.call(this,x,y,width,height)}
      HTMLAnchorElement.prototype.click=function(){window.files.push(this.download)}
      window.run=board=>exportBoard("shop",board,"pdf")
      window.__ready=true
    `,
  }))
  const long = Array.from({ length: 60 }, (_, index) => `Decision ${index + 1} stays.`).join(" ")
  const short = "Two\nlines"
  await page.evaluate(([long, short]) => (window as any).run({
    boardId: "b1", title: "Landing", version: 1, chosen: null,
    frames: [{ pageId: "p1", version: 1, name: "Hero", x: 0, y: 0, width: 390, height: 300, locked: false }],
    notes: [{ id: "n1", kind: "note", text: long, x: 440, y: 0 }, { id: "n2", kind: "note", text: short, x: 700, y: 0 }],
  }), [long, short])
  const { drawn, boxes, files } = await page.evaluate(() => { const { drawn, boxes, files } = window as any; return { drawn, boxes, files } })
  assert.deepEqual(files, ["Landing.pdf"])
  const lines = drawn.filter((row: { x: number }) => row.x === 448)
  assert.equal(lines.map((row: { text: string }) => row.text).join(""), long)
  const box = boxes.find((row: { x: number; width: number }) => row.x === 440 && row.width === 210)
  assert.ok(lines.every((row: { y: number }) => row.y > box.y && row.y < box.y + box.height), "every line is on the note")
  assert.ok(lines.every((row: { bottom: number; sheet: number }) => row.bottom < row.sheet), "every line is on the sheet")
  assert.equal(boxes.find((row: { x: number; width: number }) => row.x === 700 && row.width === 210).height, 112, "a short note keeps its size")
})
