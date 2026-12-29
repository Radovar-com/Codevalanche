import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// The real settings window over an engine that answers as controls.rs `set_settings`: one revision per save, a stale
// one refused with 409, an archived project refused, only the patched fields changed.
let bundle: Promise<string> | undefined
const build = () => bundle ??= buildCodevalancheChromiumBundle({
  stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/navigation": "const router={push(){},refresh(){}};exports.useRouter=()=>router;", "mermaid": "exports.__esModule=true;exports.default={};" },
  stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  entry: `
    import React from "react"
    import {createRoot} from "react-dom/client"
    import {CodevalancheStudioProjectSettingsWindow} from "@/app/studio/_components/project-settings/CodevalancheStudioProjectSettingsWindow"
    if(!crypto.randomUUID)crypto.randomUUID=()=>"00000000-0000-4000-8000-"+Math.random().toString(16).slice(2,14).padEnd(12,"0")
    const engine=window.engine={lifecycle:"active",down:false,posts:[],settings:{revision:3,goal:"",localAccess:true,useWorktrees:false,resumeAfterLimit:true,
      preapprovedFolderPaths:["D:\\\\old","D:\\\\keep"]},...window.setup}
    const state=()=>({revision:1,threads:{c:{threadId:"c",conversationId:"coord",role:"coordinator",status:"idle",title:"Coordinator"}},
      project:{mode:"coordinator",lifecycle:engine.lifecycle,coordinatorThreadId:"c",target:{selectedModelId:engine.model??"model-a",effort:{selection:"native_default"}},settings:{...engine.settings}}})
    const refuse=(status,code)=>Response.json({ok:false,error:code,code},{status})
    window.fetch=async(url,init={})=>{
      const at=new URL(url,location.href)
      if(at.pathname.endsWith("/workspaces/shop/projects")){
        if(init.method==="POST"){
          const body=JSON.parse(init.body); engine.posts.push(body)
          if(body.action!=="settings")return refuse(400,"projects_request_invalid")
          if(engine.lifecycle==="archived")return refuse(409,"projects_mode_unavailable")
          if(body.expectedSettingsRevision!==engine.settings.revision)return refuse(409,"projects_settings_revision_stale")
          Object.assign(engine.settings,body.patch); engine.settings.revision++
          return Response.json({ok:true,state:state()})
        }
        if(engine.down)return refuse(503,"native_request_timeout")
        if(!at.search)return Response.json({ok:true,state:state(),availability:{},presentation:{settings:{...engine.settings,capabilities:{actions:[]}},...(engine.model===""?{}:{effectiveModelLabel:"model-a"})}})
      }
      return Response.json({ok:true,models:[],settings:{},items:[]})
    }
    localStorage.setItem("codevalanche-studio:project-folders:v1",JSON.stringify({shop:["D:\\\\old","D:\\\\keep"]}))
    window.local=()=>JSON.parse(localStorage.getItem("codevalanche-studio:project-folders:v1")).shop
    createRoot(document.getElementById("root")).render(<CodevalancheStudioProjectSettingsWindow open onOpenChange={()=>{}} initialTab={window.setup.tab}
      workspace={{id:"shop",name:"Shop",rootDir:"D:\\\\shop",coordinatorSummary:{coordinatorConversationId:"coord",lifecycle:engine.lifecycle,working:false,waitingCount:0,counts:{working:0,queued:0}}}}/>)
    window.__ready=true
  `,
})
const mount = async (t: TestContext, setup: Record<string, unknown>) => openCodevalancheChromiumBundle(t, `window.setup=${JSON.stringify(setup)};${await build()}`)
const folders = (page: any) => page.getByTestId("project-settings-folder").locator("p").allInnerTexts()
const read = (page: any) => page.evaluate(() => ({ local: (window as any).local(), mission: (window as any).engine.settings.preapprovedFolderPaths, posts: (window as any).engine.posts.length }))
const removeOld = (page: any) => page.getByTestId("project-settings-folder").filter({ hasText: "old" }).getByRole("button").click()

test("a folder removed while the coordinator's settings cannot be read is not shown as removed", async t => {
  const { page } = await mount(t, { tab: "folders", down: true })
  await removeOld(page)
  await page.getByTestId("project-settings-folders-notice").waitFor({ timeout: 4_000 })
  assert.deepEqual(await folders(page), ["D:\\shop", "D:\\old", "D:\\keep"])
  assert.deepEqual((await read(page)).local, ["D:\\old", "D:\\keep"])
})

test("a folder of a stopped coordinator can be removed, and one of a closed mission says it could not", async t => {
  const stopped = await mount(t, { tab: "folders", lifecycle: "stopped" })
  await stopped.page.waitForLoadState("networkidle")
  await removeOld(stopped.page)
  await stopped.page.getByTestId("project-settings-folder").filter({ hasText: "old" }).waitFor({ state: "detached", timeout: 4_000 })
  assert.deepEqual(await read(stopped.page), { local: ["D:\\keep"], mission: ["D:\\keep"], posts: 1 })
  const closed = await mount(t, { tab: "folders", lifecycle: "archived" })
  await removeOld(closed.page)
  await closed.page.getByTestId("project-settings-folders-notice").waitFor({ timeout: 4_000 })
  assert.deepEqual((await read(closed.page)).mission, ["D:\\old", "D:\\keep"])
})

test("with the coordinator on, a removed folder leaves both lists", async t => {
  const { page, errors } = await mount(t, { tab: "folders" })
  await removeOld(page)
  await page.getByTestId("project-settings-folder").filter({ hasText: "old" }).waitFor({ state: "detached" })
  assert.deepEqual(await read(page), { local: ["D:\\keep"], mission: ["D:\\keep"], posts: 1 })
  assert.deepEqual(errors, [])
})

test("after a save refused because the settings had changed, the next try goes through", async t => {
  const { page } = await mount(t, { tab: "folders" })
  await page.getByTestId("project-settings-folder").nth(2).waitFor()
  await page.evaluate(() => { const settings = (window as any).engine.settings; settings.goal = "Set elsewhere"; settings.revision++ })
  await removeOld(page)
  await page.getByTestId("project-settings-folders-notice").waitFor()
  await removeOld(page)
  await page.getByTestId("project-settings-folder").filter({ hasText: "old" }).waitFor({ state: "detached", timeout: 4_000 })
  assert.deepEqual(await page.evaluate(() => { const { goal, preapprovedFolderPaths } = (window as any).engine.settings; return { goal, preapprovedFolderPaths } }),
    { goal: "Set elsewhere", preapprovedFolderPaths: ["D:\\keep"] })
})

test("the switch \"Ask me before merging\" is off at first, and what the owner picks is what the engine has", async t => {
  const { page, errors } = await mount(t, { tab: "coordinator" })
  const row = page.getByTestId("project-settings-ask-before-merge"), toggle = page.getByTestId("project-settings-ask-before-merge-switch")
  await toggle.waitFor({ timeout: 4_000 })
  assert.match(await row.innerText(), /Ask me before merging/)
  const now = () => page.evaluate(() => [(window as any).engine.settings.askBeforeMerge, (window as any).engine.posts.map((post: any) => post.patch)])
  assert.equal(await toggle.getAttribute("aria-checked"), "false")
  for (const on of [true, false]) {
    await row.locator("label").click()
    await page.waitForFunction(on => (window as any).engine.settings.askBeforeMerge === on, on, { timeout: 4_000 })
    await page.locator(`[data-testid="project-settings-ask-before-merge-switch"][aria-checked="${on}"]:not([disabled])`).waitFor({ timeout: 4_000 })
  }
  assert.deepEqual(await now(), [false, [{ askBeforeMerge: true }, { askBeforeMerge: false }]])
  assert.deepEqual(errors, [])
})

test("a Coordinator nobody wrote to yet has no model, and its settings can already be changed", async t => {
  const { page, errors } = await mount(t, { tab: "coordinator", model: "" })
  await page.getByTestId("project-settings-ask-before-merge").locator("label").click({ timeout: 4_000 })
  await page.waitForFunction(() => (window as any).engine.settings.askBeforeMerge === true, undefined, { timeout: 4_000 })
  assert.equal(await page.getByTestId("project-settings-coordinator-model").count(), 0)
  assert.deepEqual(errors, [])
})

test("a project receives messages by default and the switch writes only the selected setting", async t => {
  const { page, errors } = await mount(t, { tab: "coordinator" })
  const toggle = page.getByTestId("project-settings-project-messages-switch")
  await page.getByTestId("project-settings-ask-before-merge-switch").waitFor({ timeout: 4_000 })
  assert.equal(await toggle.count(), 1)
  assert.equal(await toggle.getAttribute("aria-checked"), "true")
  for (const on of [false, true]) {
    await toggle.click()
    await page.waitForFunction(on => (window as any).engine.settings.projectMessages === on, on, { timeout: 4_000 })
    await page.locator(`[data-testid="project-settings-project-messages-switch"][aria-checked="${on}"]:not([disabled])`).waitFor({ timeout: 4_000 })
  }
  assert.deepEqual(await page.evaluate(() => (window as any).engine.posts.map((entry: any) => entry.patch)), [{ projectMessages: false }, { projectMessages: true }])
  assert.deepEqual(errors, [])
})
