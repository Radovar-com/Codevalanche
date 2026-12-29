import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("default browser reports explicit failures once without echoing the target or retrying",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":"exports.translateCodevalancheStudio=key=>key",
      "components/ui/toast":"exports.showToast=value=>window.notices.push(value)",
      "lib/desktop/settings/codevalancheDesktopSettingsClient":"module.exports={}",
      "lib/desktop/codevalancheDesktopSettings":"module.exports={}",
    },
    entry:`
      import {openInDefaultBrowser} from "@/app/studio/_components/codevalancheStudioLocalLinkOpen"
      window.notices=[]
      window.calls=0
      window.open=()=>{throw Error("unexpected fallback")}
      for(const result of [{ok:true},undefined,{ok:false,error:"private"},new Error("private")]){
        window.codevalancheDesktop={openExternal:async url=>{
          window.calls++
          if(result instanceof Error) throw result
          return result
        }}
        openInDefaultBrowser("https://example.test/private")
      }
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script)
  assert.deepEqual(errors,[])
  assert.equal(await page.evaluate(()=>Reflect.get(window,"calls")),4)
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"notices")),
    Array(2).fill({kind:"error",message:"studio.links.openFailed"}))
})

test("project card reports a failed read and ignores a late response from another project",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":"exports.translateCodevalancheStudio=key=>key;exports.useCodevalancheStudioLocalization=()=>({t:key=>key,translator:{formattingLocale:'en'}})",
      "app/studio/_components/CodevalancheStudioProjectIcon":"exports.CodevalancheStudioProjectIcon=()=>null",
      "app/studio/_components/codevalancheStudioConversationData":"exports.fetchWorkspaceConversationList=({workspaceId})=>new Promise((resolve,reject)=>window.pending[workspaceId]={resolve,reject})",
    },
    entry:`
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioProjectTabCard as Card} from "@/app/studio/_components/CodevalancheStudioProjectTabCard"
      window.pending={}
      const root=createRoot(document.getElementById("root"))
      window.openProject=id=>root.render(<Card workspaceId={id} name={id} left={0} top={0} problem="" running={[]} unread={[]} openConversationId="chat"/>)
      window.openProject("One")
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script)
  const card=page.getByTestId("project-tab-card")
  const read=(id:string)=>page.waitForFunction(id=>!!Reflect.get(window,"pending")[id],id)
  const open=(id:string)=>page.evaluate(id=>Reflect.get(window,"openProject")(id),id)
  await read("One")
  await open("Two")
  await read("Two")
  await page.evaluate(()=>Reflect.get(window,"pending").Two.reject(new Error("private")))
  await page.evaluate(()=>Reflect.get(window,"pending").One.resolve([{id:"chat",title:"Old title"}]))
  const settled=()=>page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
  await settled()
  const message=await card.innerText()
  const retry=card.getByRole("button",{name:"studio.core.tryAgain"})
  assert.equal(await retry.count(),1)
  await page.evaluate(()=>delete Reflect.get(window,"pending").Two)
  await retry.click()
  await read("Two")
  assert.equal(await card.getByRole("alert").count(),1)
  await page.evaluate(()=>Reflect.get(window,"pending").Two.resolve([{id:"chat",title:"New title"}]))
  await settled()
  assert.match(await card.innerText(),/New title/)
  assert.equal(await card.getByRole("alert").count(),0)
  await open("Three")
  await read("Three")
  await page.evaluate(()=>Reflect.get(window,"pending").Three.resolve([]))
  await settled()
  assert.deepEqual(errors,[])
  assert.equal(await card.innerText(),"Three")
  assert.doesNotMatch(message,/Old title|private/)
  assert.match(message,/studio.conversations.loadFailed/)
})
