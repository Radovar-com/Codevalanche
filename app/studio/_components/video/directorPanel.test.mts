import test from "node:test"
import assert from "node:assert/strict"
import type { Plugin } from "esbuild"
import { chromeOnly, mixPage } from "../../../../tests/helpers/mixBrowser.mts"

const decoder: Plugin = { name: "test-source", setup(build) {
  build.onLoad({ filter: /video[\\/]media[\\/]analyze\.ts$/ }, () => ({ loader: "ts", contents: `
    export class ClipMediaError extends Error {}
    export const analyze = async () => ({ duration: 4, width: 640, height: 360, audio: "absent", pauses: [], thumbnails: [] })` }))
} }
const host = `
import { createRoot } from "react-dom/client"
import Editor from "./app/studio/_components/video/Editor.tsx"
import { completedMixTurn } from "./app/studio/_components/video/modelChoice.ts"
import { StudioCreativeDock } from "./app/studio/_components/studioCreativeDock.ts"
const root = createRoot(document.getElementById("app"))
const scope = JSON.stringify(["test", "guest", "workspace", "root", "chat"])
let draft
const project = { register:()=>()=>{}, add:text=>draft=text, label:"Add to chat", chat:"Project", draftHint:"" }
const dock = { target: document.getElementById("notices"), show(){}, claim:()=>()=>{} }
const show = latest => root.render(<StudioCreativeDock.Provider value={dock}>
  <Editor locale="en" scope={scope} project={{ ...project, latest }} onClose={()=>root.render(null)}/>
</StudioCreativeDock.Provider>)
window.answer = () => show(completedMixTurn([
  { id:"message:desktop-run-user:test", kind:"user", relatedId:"test", body:draft },
  { id:"message:desktop-run-assistant:test", kind:"agent", relatedId:"test", status:"neutral",
    body:JSON.stringify({reviews:[{scene:2, reason:"The same jacket."}]}) }
]))
show()
`

test("a completed Studio turn can recover a missing chat projection only for the pending scene request", chromeOnly, () =>
  mixPage(host + `
    import { publishAgentChatRunBoundary } from "./app/studio/_components/containers/agentChatRunBoundarySignal.ts"
    window.reads = 0
    window.fetch = async (url) => {
      if (!String(url).includes("/workspaces/workspace/conversations/chat/report")) throw Error("wrong conversation")
      window.reads++
      const createdAt = new Date().toISOString()
      return Response.json({ok:true,report:{workspaceId:"workspace",conversationId:"chat",entries:[
        {id:"message:desktop-run-user:test",kind:"user",relatedId:"test",body:draft,createdAt},
        {id:"message:desktop-run-assistant:test",kind:"agent",relatedId:"test",status:"neutral",createdAt,
          body:JSON.stringify({reviews:[{scene:1,reason:"Red lamp"},{scene:2,reason:"Blue lamp"}]})}
      ]}})
    }
    window.finish = (conversationId,runId) => publishAgentChatRunBoundary({
      conversationKey:"workspace:"+conversationId,runId,settled:true
    })
  `, async page => {
    const id = (name:string) => page.getByTestId(name)
    await id("clip-files-input").setInputFiles({ name: "test.mp4", mimeType: "video/mp4", buffer: Buffer.from("movie") })
    await id("clip-tab-edit").click()
    await id("clip-time").press("ArrowRight")
    await id("clip-split").click()
    await id("clip-time").press("Home")
    await id("clip-tab-layers").click()
    const open = id("mix-director").locator("summary")
    await open.first().click()
    await id("mix-note").fill("Red lamp")
    await open.last().click()
    await id("mix-review-draft").click()
    await page.evaluate("window.finish('elsewhere','test')")
    assert.equal(await page.evaluate("window.reads"), 0)
    await page.evaluate("window.finish('chat','older')")
    await page.waitForFunction("window.reads === 1", undefined, {timeout:3000})
    assert.equal(await id("mix-review-apply").count(), 0)
    await page.evaluate("window.finish('chat','test')")
    await id("mix-review-apply").waitFor({timeout:3000})
    assert.equal(await id("mix-link-1").isChecked(),false)
    await id("mix-review-apply").click()
    assert.equal(await id("mix-link-1").isChecked(),true)
  }, [decoder]))

test("a continuity reply survives switching tools, then waits for acceptance and can be withdrawn", chromeOnly, () =>
  mixPage(host, async page => {
    const id = (name: string) => page.getByTestId(name)
    await id("clip-files-input").setInputFiles({ name: "test.mp4", mimeType: "video/mp4", buffer: Buffer.from("movie") })
    await id("clip-tab-edit").click()
    await id("clip-time").press("ArrowRight")
    await id("clip-split").click()
    await id("clip-time").press("Home")
    await id("clip-tab-layers").click()
    const open = id("mix-director").locator("summary")
    await open.first().click()
    await id("mix-note").fill("Blue jacket")
    await open.last().click()
    await id("mix-review-draft").click()
    await id("clip-tab-text").click()
    await page.evaluate("window.answer()")
    await id("clip-tab-layers").click()
    if (!await id("mix-note").isVisible()) await open.first().click()
    assert.equal(await id("mix-link-1").isChecked(), false)
    assert.equal(await id("mix-review-apply").count(), 1)
    await id("mix-review-apply").click()
    assert.equal(await id("mix-link-1").isChecked(), true)
    await id("mix-note").fill("Green jacket")
    await id("mix-remove-ai").click()
    assert.equal(await id("mix-note").inputValue(), "Green jacket")
    assert.equal(await id("mix-link-1").isChecked(), false)
  }, [decoder]))
