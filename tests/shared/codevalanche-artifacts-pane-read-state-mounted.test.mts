import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

// The real pane over the real reader. Only the engine answers are played here, as the artifacts route does
// (desktop/src-tauri/src/native_route_extensions/artifacts.rs): the list, one document, or a refusal
// `{ok:false,code,error}` with its status.
async function openPane(t: Parameters<typeof openCodevalancheChromiumBundle>[0], answers: { list?: unknown; file?: unknown }, options: { fakeClock?: boolean } = {}) {
  return openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioArtifactsView} from "@/app/studio/_components/CodevalancheStudioArtifactsPane"
      import {useCodevalancheStudioArtifacts} from "@/app/studio/_components/useCodevalancheStudioArtifacts"
      window.engine=${JSON.stringify(answers)};window.asked=[]
      window.fetch=async url=>{
        if(!String(url).includes("/artifacts?"))return new Response("{}",{status:404})
        const kind=new URL(url,location.href).searchParams.has("path")?"file":"list"
        window.asked.push(kind)
        if(window.engine[kind]==="pending")return new Promise(()=>{})
        const value=window.engine[kind]
        return new Response(JSON.stringify(value??{ok:false,code:"projects_io",error:"The project store is busy."}),{status:value?200:500,headers:{"content-type":"application/json"}})
      }
      function App(){
        const state=useCodevalancheStudioArtifacts({workspaceId:"shop",workspaceRoot:"/shop",conversationId:"chat-1",visible:true,onOpen(){},onShowInFiles(){}})
        window.artifacts=state
        return <div style={{display:"flex",flexDirection:"column",height:600}}><CodevalancheStudioArtifactsView state={state} controls={null}/></div>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  }), options)
}
const list = (documents: unknown[] = []) => ({ ok: true, workspaceId: "shop", documents, pages: [], boards: [], canOpenExternally: false })
const EMPTY = "No documents yet"

test("a list that could not be read is not called empty", async t => {
  const { page } = await openPane(t, {})
  await page.getByRole("button", { name: "Retry" }).waitFor()
  assert.equal(await page.getByText(EMPTY).count(), 0)
  await page.evaluate(value => { (window as any).engine.list = value }, list())
  await page.getByRole("button", { name: "Retry" }).click()
  await page.getByText(EMPTY).waitFor()
  assert.equal(await page.getByRole("button", { name: "Retry" }).count(), 0)
})

test("a list still being read is not called empty", async t => {
  const { page } = await openPane(t, { list: "pending" })
  await page.waitForFunction(() => (window as any).asked.includes("list"))
  assert.equal(await page.getByText(EMPTY).count(), 0)
  await page.getByTestId("artifacts-all").getByRole("status").waitFor()
})

const report = (content: string) => ({ ok: true, workspaceId: "shop", document: { path: "report.md", title: "report.md", kind: "markdown", content, modifiedAt: "2026-12-20T10:00:00Z", missing: false } })

test("an open document stays on screen when a later refresh fails, and the next good one updates it", async t => {
  const { page } = await openPane(t, { list: list(), file: report("Total: 41") }, { fakeClock: true })
  await page.getByText(EMPTY).waitFor()
  await page.evaluate(() => (window as any).artifacts.open("report.md"))
  await page.getByText("Total: 41").waitFor()
  await page.evaluate(() => { (window as any).engine.file = null })
  await page.clock.runFor(5_100)
  await page.getByRole("button", { name: "Retry" }).waitFor()
  assert.equal(await page.getByText("Total: 41").count(), 1, "the text already read is kept under the error")
  await page.evaluate(value => { (window as any).engine.file = value }, report("Total: 42"))
  await page.getByRole("button", { name: "Retry" }).click()
  await page.getByText("Total: 42").waitFor()
  assert.equal(await page.getByRole("button", { name: "Retry" }).count(), 0)
})

test("a document that was never read shows only the error", async t => {
  const { page } = await openPane(t, { list: list() })
  await page.getByText(EMPTY).waitFor()
  await page.evaluate(() => (window as any).artifacts.open("report.md"))
  await page.getByRole("button", { name: "Retry" }).waitFor()
  assert.equal(await page.getByText("Loading…").count(), 0)
})
