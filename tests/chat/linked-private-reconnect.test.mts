import { listCodevalancheLocaleBundles } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { vercelReconnectCopy } from "../../lib/localization/codevalancheVercelReconnectCopy.ts"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// Every language is read below; the app itself downloads only the chosen one.
await listCodevalancheLocaleBundles()

const marker = "fictional-private-mark"
let cached: {key:string;script:string} | undefined
async function mount(t: TestContext, service: "supabase" | "vercel", settings = false) {
  const key = service + String(settings)
  const script = cached?.key === key ? cached.script : await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { ConnectedServiceConversation } from "@/app/studio/_components/ConnectedServiceConversation"
      import { useConnectedServiceConversation } from "@/app/studio/_components/useConnectedServiceConversation"
      import { CodevalancheVercelSettings } from "@/app/studio/settings/_components/CodevalancheVercelSettings"
      const service="${service}", secret="${marker}"
      const p=window.lab={mode:"ok",actions:[],opened:0,changed:0,settings:0,reads:0,scoped:0,leak:false}
      new MutationObserver(()=>{if(document.body.innerText.includes(secret))p.leak=true}).observe(document.body,{subtree:true,childList:true,characterData:true})
      p.refresh=()=>window.dispatchEvent(new Event("codevalanche-connected-services-changed"))
      window.addEventListener("codevalanche-connected-services-changed",()=>p.changed++)
      window.addEventListener("codevalanche-studio-open-settings",()=>p.settings++)
      window.codevalancheDesktop={openExternal: async url=>{p.opened++;return {ok:true}}}
      URL.createObjectURL=blob=>{blob.text().then(text=>p.exported=text);return "blob:test"}
      HTMLAnchorElement.prototype.click=()=>{}
      const result=data=>Response.json({ok:true,...data})
      const late=data=>new Promise(resolve=>{p.resolve=()=>resolve(result(data))})
      window.fetch=async (path,init={})=>{
        const url=new URL(path,location.href), api=url.pathname.split("/").at(-1)
        if (path.includes(secret)) p.leak=true
        if (init.body) {
          const body=JSON.parse(init.body)
          const allowed=service==="vercel" && api==="vercel" && JSON.stringify(body)===JSON.stringify(p.unlinked
            ? {action:"connect",token:secret}
            : {action:"reconnect",workspaceId:"demo",revision:"a".repeat(64),token:secret})
          if (!allowed && (service!=="supabase" || api!=="connectors" || init.body.includes(secret))) p.leak=true
          p.actions.push(body.action)
          if (api==="connectors" && body.action==="connect") return result({pendingId:"ticket",authorizationUrl:"https://example.invalid/?state="+secret})
          if(body.action==="cancel") return result({})
          if (p.mode==="denied") return Response.json({ok:false,error:"vercel_target_changed",reason:secret},{status:409})
          if (p.mode==="late") return late({state:"connected",accountLabel:secret})
          p.connected=true
          return result({state:"connected",accountLabel:secret})
        }
        if(api==="settings")return result({})
        if(api==="connected-services"){
          const action={id:"same",at:"2026-01-01T00:00:00Z",service,operation:service==="vercel"?"publish":"read",
            outcome:"reconnect",target:p.target??(service==="vercel"?"team/site":"Database"),accessToken:secret}
          return result({actions:url.searchParams.get("conversationId")==="a"?[action]:[],available:[]})
        }
        if(api!==service || url.searchParams.get("workspaceId")!=="demo"){p.unexpected=api;throw Error("unexpected route")}
        p.reads++
        const wrong=p.mode==="wrong", changed=p.mode==="changed"
        if(api==="vercel"){
          const scoped=url.searchParams.get("scope")==="team"
          if(scoped)p.scoped++
          return result({installed:true,encryptionAvailable:true,authenticated:!!p.connected,
            scopes:p.connected?[wrong?"other":"team"]:[],projects:p.connected&&scoped?[p.mode==="missing"?"other":"site"]:[],
            link:p.unlinked?null:{scope:"team",project:changed?"other":"site",revision:p.mode==="unknown"?undefined:(p.mode==="rebound"?"b":"a").repeat(64)},token:secret})
        }
        const project={name:"Database",id:changed?"other":"db"}
        const data={available:true,state:p.connected?"connected":"needs_sign_in",
          projects:p.connected?(p.mode==="missing"?[]:[wrong?{name:"Database",id:"other"}:project]):[],
          results:[secret],binding:{project,revision:changed?"v2":"v1",allowChanges:false}}
        if(p.connected && p.mode==="refresh")return late(data)
        return result(data)
      }
      function Agent({id}){
        const data=useConnectedServiceConversation("demo",id,false)
        return <section data-agent={id}><ConnectedServiceConversation {...data} workspaceId="demo"/></section>
      }
      createRoot(document.getElementById("root")).render(${settings ? '<CodevalancheVercelSettings workspaceId="demo"/>' : '<><Agent id="a"/><Agent id="b"/></>'})
      window.__ready=true
    `,
  })
  cached = {key,script}
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  page.setDefaultTimeout(9000)
  page.on("console", msg => { if (msg.text().includes(marker)) errors.push("console") })
  const dialog = page.getByRole("dialog")
  const input = dialog.locator("input[type=password]")
  const patch = (data: Record<string,unknown>) => page.evaluate(data => { Object.assign((window as any).lab,data) },data)
  const open = async () => {
    if (settings) await page.getByRole("button",{name:"Connect",exact:true}).click()
    else await page.getByTestId("service-reconnect").click()
    assert.equal(await page.evaluate(() => (window as any).lab.settings),0)
    await dialog.waitFor()
  }
  const submit = async () => {
    if (service==="supabase") return page.getByTestId("supabase-connect").click()
    await input.fill(marker)
    assert.equal(await page.evaluate(secret=>Array.from(document.querySelectorAll("input,textarea")).filter(el=>(el as HTMLInputElement).value.includes(secret)).length,marker),1)
    await dialog.getByRole("button",{name:"Save securely"}).click()
  }
  const check = async (actions: string[]) => {
    if (!settings) {
      await page.getByTestId("service-history-export").click()
      await page.waitForFunction(() => !!(window as any).lab.exported)
      await page.getByText("Service activity",{exact:true}).click()
      await dialog.waitFor()
    }
    const result = await page.evaluate(secret => {
      const p=(window as any).lab
      const surface=Array.from(document.body.children).filter(el=>el.tagName!=="SCRIPT").map(el=>el.outerHTML)
      const values=Array.from(document.querySelectorAll("input,textarea"),el=>(el as HTMLInputElement).value)
      return [p.actions,p.leak || p.unexpected || false,JSON.stringify([surface,values,p.exported,localStorage,sessionStorage,location.href]).includes(secret)]
    },marker)
    assert.deepEqual(result,[actions,false,false])
    assert.deepEqual(errors,[])
  }
  return {page,dialog,input,open,patch,submit,check}
}

for (const service of ["supabase","vercel"] as const) {
  const posts = service==="supabase"?["connect","wait"]:["reconnect"]
  test(service+" refuses the wrong account and an unavailable project, then verifies a matching one",async t=>{
    const {open,submit,dialog,patch,page,check}=await mount(t,service)
    for (const mode of ["wrong","missing","ok"]) {
      await patch({mode,connected:false})
      await open()
      await submit()
      if(mode==="ok") await dialog.getByRole("status").filter({hasText:"Connected"}).waitFor()
      else {
        await dialog.getByRole("alert").waitFor()
        assert.doesNotMatch(await dialog.innerText(),/Connected|fictional-private-mark/)
      }
      await page.keyboard.press("Escape")
    }
    assert.equal(await page.getByTestId("service-reconnect").count(),0)
    await check([...posts,...posts,...posts])
  })
  test(service+" abandons a pending answer and ignores it after reopening",async t=>{
    const {open,submit,patch,page,dialog,input,check}=await mount(t,service)
    await patch({mode:"late"})
    await open()
    await submit()
    await page.waitForFunction(()=>!!(window as any).lab.resolve)
    await dialog.getByRole("button",{name:"Cancel",exact:true}).click()
    await open()
    if(service==="vercel") assert.equal(await input.inputValue(),"")
    else await page.getByTestId("supabase-connect").waitFor()
    const counts=()=>page.evaluate(()=>{const p=(window as any).lab;return [p.reads,p.changed,p.opened]})
    const before=await counts()
    await page.evaluate(()=>{(window as any).lab.resolve();return new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))})
    assert.deepEqual(await counts(),before)
    assert.doesNotMatch(await dialog.innerText(),/Connected|fictional-private-mark/)
    await page.keyboard.press("Escape")
    await check(service==="supabase"?[...posts,"cancel"]:posts)
  })
  test(service+" checks the binding again at consent, including a same-name replacement",async t=>{
    const {open,submit,patch,page,dialog,input,check}=await mount(t,service)
    await open()
    await (service==="vercel"?input:page.getByTestId("supabase-connect")).waitFor()
    await patch({mode:"changed"})
    await submit()
    await dialog.getByRole("alert").waitFor()
    await page.keyboard.press("Escape")
    await check([])
  })
}

test("reusing a Vercel request id cannot carry a token to a different team or project",async t=>{
  const {open,input,dialog,page,check}=await mount(t,"vercel")
  await open()
  await input.fill(marker)
  const retired=await input.elementHandle()
  for (const target of ["other/site","team/other","site"]) {
    await page.evaluate(target=>{
      const p=(window as any).lab
      p.target=target
      p.refresh()
    },target)
    await dialog.waitFor({state:"detached"})
    assert.equal(await retired.evaluate(el=>(el as HTMLInputElement).value.length),0)
    await open()
    await dialog.getByRole("alert").waitFor()
    assert.equal(await input.count(),0)
    await page.keyboard.press("Escape")
  }
  await check([])
})

test("abandoning the final Supabase read cannot refresh another agent",async t=>{
  const {open,submit,patch,page,dialog,check}=await mount(t,"supabase")
  await patch({mode:"refresh"})
  await open()
  await submit()
  await page.waitForFunction(()=>!!(window as any).lab.resolve)
  await dialog.getByRole("button",{name:"Cancel",exact:true}).click()
  await page.evaluate(()=>{(window as any).lab.resolve();return new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))})
  assert.equal(await page.evaluate(()=>(window as any).lab.changed),0)
  await check(["connect","wait"])
})

test("Vercel settings check the linked team's projects before claiming success",async t=>{
  const {open,submit,page,dialog,patch,check}=await mount(t,"vercel",true)
  await patch({mode:"missing"})
  await open()
  await submit()
  await dialog.getByRole("alert").waitFor()
  assert.ok(await page.evaluate(()=>(window as any).lab.scoped>0))
  await page.keyboard.press("Escape")
  await page.getByRole("alert").waitFor()
  assert.doesNotMatch(await page.getByTestId("vercel-settings").innerText(),/Connected ·/)
  await check(["reconnect"])
})

test("a native refusal never retries as ordinary Vercel connect or discloses its payload",async t=>{
  const {open,input,dialog,submit,page,patch,check}=await mount(t,"vercel")
  for(const mode of ["rebound","denied","unknown"]){
    await patch({mode:"ok"})
    await open()
    await input.waitFor()
    await patch({mode})
    await submit()
    await dialog.getByRole("alert").waitFor()
    await page.keyboard.press("Escape")
  }
  await check(["reconnect"])
})

test("ordinary Vercel setup without a linked project keeps its original contract",async t=>{
  const {open,submit,page,patch,check}=await mount(t,"vercel",true)
  await patch({unlinked:true})
  await open()
  await page.keyboard.press("Escape")
  await open()
  await submit()
  await page.getByRole("combobox").waitFor()
  await page.keyboard.press("Escape")
  await check(["connect"])
})

test("a new link appearing during ordinary setup requires a fresh review",async t=>{
  const {open,input,submit,page,dialog,patch,check}=await mount(t,"vercel",true)
  await patch({unlinked:true})
  await open()
  await page.keyboard.press("Escape")
  await open()
  await input.waitFor()
  await patch({unlinked:false})
  await submit()
  await dialog.getByRole("alert").waitFor()
  await page.keyboard.press("Escape")
  await check([])
})

test("credential-shaped targets cannot enter the message or its export",async t=>{
  const {page,patch}=await mount(t,"supabase")
  await page.getByTestId("service-reconnect").waitFor()
  await patch({target:"Database TOKEN="+marker})
  await page.evaluate(()=>(window as any).lab.refresh())
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))
  const exportButton=page.getByTestId("service-history-export")
  if(await exportButton.count()){
    await exportButton.click()
    await page.waitForFunction(()=>!!(window as any).lab.exported)
    assert.equal(await page.evaluate(secret=>(window as any).lab.exported.includes(secret),marker),false,"marker in exported history")
  }
  assert.doesNotMatch(await page.locator("body").innerText(),/fictional-private-mark/)
  assert.equal(await page.getByTestId("service-reconnect").count(),0)
  assert.equal(await page.getByTestId("service-history-export").count(),0)
})

test("all supported locales explain the shared Vercel connection",()=>{
  assert.ok(new Set(CODEVALANCHE_UI_LOCALE_TAGS.map(tag=>vercelReconnectCopy(tag).trim())).size >= 18)
})
