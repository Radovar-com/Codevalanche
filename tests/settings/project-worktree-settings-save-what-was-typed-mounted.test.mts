import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// The real settings window over an engine that answers as controls.rs `set_settings`: one revision per save, a stale
// one refused with 409, only the patched fields changed; an environment variable takes the value it is given,
// an empty one too (controls.rs:175-191, :234-238), and "minFreeGb" 0 is a value like any other (:153).
let bundle: Promise<string> | undefined
const build = () => bundle ??= buildCodevalancheChromiumBundle({
  stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/navigation": "const router={push(){},refresh(){}};exports.useRouter=()=>router;", "mermaid": "exports.__esModule=true;exports.default={};" },
  stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  entry: `
    import React from "react"
    import {createRoot} from "react-dom/client"
    import {CodevalancheStudioProjectSettingsWindow} from "@/app/studio/_components/project-settings/CodevalancheStudioProjectSettingsWindow"
    if(!crypto.randomUUID)crypto.randomUUID=()=>"00000000-0000-4000-8000-"+Math.random().toString(16).slice(2,14).padEnd(12,"0")
    const engine=window.engine={lifecycle:"active",down:false,posts:[],env:{},settings:{revision:3,goal:"",localAccess:true,useWorktrees:false,resumeAfterLimit:true,agentEnvNames:[],minFreeGb:30,heavyCommands:[],setupCommand:null,
      preapprovedFolderPaths:["D:\\\\old","D:\\\\keep"]},...window.setup}
    const state=()=>({revision:1,threads:{c:{threadId:"c",conversationId:"coord",role:"coordinator",status:"idle",title:"Coordinator"}},
      project:{mode:"coordinator",lifecycle:engine.lifecycle,coordinatorThreadId:"c",target:{selectedModelId:"model-a",effort:{selection:"native_default"}},settings:{...engine.settings}}})
    const refuse=(status,code)=>Response.json({ok:false,error:code,code},{status})
    window.fetch=async(url,init={})=>{
      const at=new URL(url,location.href)
      if(at.pathname.endsWith("/workspaces/shop/projects")){
        if(init.method==="POST"){
          const body=JSON.parse(init.body)
          if(body.action==="retained_worktrees")return Response.json({ok:true,copies:[]})
          engine.posts.push(body)
          if(body.action!=="settings")return refuse(400,"projects_request_invalid")
          if(engine.lifecycle==="archived")return refuse(409,"projects_mode_unavailable")
          if(body.expectedSettingsRevision!==engine.settings.revision)return refuse(409,"projects_settings_revision_stale")
          const {agentEnv,...rest}=body.patch; Object.assign(engine.settings,rest); engine.settings.revision++
          for(const [key,value] of Object.entries(agentEnv||{})){ if(value===null)delete engine.env[key]; else engine.env[key]=value }
          engine.settings.agentEnvNames=Object.keys(engine.env)
          return Response.json({ok:true,state:state()})
        }
        if(engine.down)return refuse(503,"native_request_timeout")
        if(!at.search)return Response.json({ok:true,state:state(),availability:{},presentation:{settings:{...engine.settings,capabilities:{actions:[]}},effectiveModelLabel:"model-a"}})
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
const mounted = async (t: TestContext, setup: Record<string, unknown> = {}) => {
  const { page, errors } = await mount(t, { tab: "folders", ...setup })
  const part = page.getByTestId("project-settings-worktrees")
  await part.waitFor({ timeout: 6_000 })
  const field = (name: string) => part.locator(`input[id$="-${name}"], textarea[id$="-${name}"]`)
  const env = () => page.evaluate(() => (window as any).engine.env)
  return { page, errors, part, field, env }
}

test("a saved environment variable keeps its value: nothing is left to save over it", async t => {
  const { page, part, field, env } = await mounted(t)
  await field("name").fill("API_KEY")
  await field("value").fill("secret")
  const save = part.locator("fieldset").getByRole("button", { name: "Save", exact: true })
  await save.click()
  await part.locator("fieldset li").getByText("API_KEY", { exact: true }).waitFor({ timeout: 4_000 })
  assert.deepEqual(await env(), { API_KEY: "secret" })
  assert.equal(await field("name").inputValue(), "")
  assert.equal(await save.count(), 0, "a second Save would write an empty value over the saved one")
  assert.equal(await page.evaluate(() => (window as any).engine.posts.length), 1)
})

test("a value being typed stays when another setting is saved, and when its own save is refused", async t => {
  const { page, part, field, env } = await mounted(t)
  await field("name").fill(" API_KEY ")
  await field("value").fill("secret")
  await field("setup").fill("npm ci")
  await part.getByRole("button", { name: "Save", exact: true }).first().click()
  await page.waitForFunction(() => (window as any).engine.settings.setupCommand === "npm ci")
  await part.locator("fieldset").getByRole("button", { name: "Save", exact: true }).waitFor()
  assert.equal(await field("value").inputValue(), "secret")
  await page.evaluate(() => { (window as any).engine.settings.revision++ })
  await part.locator("fieldset").getByRole("button", { name: "Save", exact: true }).click()
  await part.getByRole("alert").first().waitFor()
  assert.equal(await field("value").inputValue(), "secret", "the refused value is still there to save again")
  assert.deepEqual(await env(), {})
  await part.locator("fieldset").getByRole("button", { name: "Save", exact: true }).click()
  await part.locator("fieldset li").getByText("API_KEY", { exact: true }).waitFor({ timeout: 4_000 })
  assert.deepEqual(await env(), { API_KEY: "secret" })
})

test("an emptied free space field offers nothing to save, and a typed one is saved as typed", async t => {
  const { page, part, field } = await mounted(t)
  const save = field("disk").locator("..").getByRole("button", { name: "Save", exact: true })
  await field("disk").fill("")
  assert.equal(await save.count(), 0, "an empty field is not 0 GB: Save would switch the free space check off")
  await field("disk").fill("45")
  await save.click()
  await page.waitForFunction(() => (window as any).engine.settings.minFreeGb === 45)
})
