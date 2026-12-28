import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("the side chat copy note leaves room to type in a split pane", async t => {
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "app/studio/_components/CodevalancheAppIconBadge":"exports.useAppIconBadgeCurrentConversation=()=>{}",
      "app/studio/_components/containers/AgentChatContainer":"exports.AgentChatContainer=()=>null",
    },
    entry:`
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioSideChatBridgeControls as Bridge } from "@/app/studio/_components/CodevalancheStudioSideChatPanel"
      import { Textarea } from "@/components/ui/textarea"
      import { installCodevalancheLocalizationSource,refreshCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
      const root=createRoot(document.getElementById("root"))
      window.hits=[]
      window.show=async (uiLocale,width)=>{
        installCodevalancheLocalizationSource(async()=>({settings:{uiLocale,timeFormat:"system"},writable:false}))
        await refreshCodevalancheLocalization({invalidate:true})
        root.render(<main key={uiLocale} lang={uiLocale} dir={uiLocale==="ar"?"rtl":"ltr"} className="flex flex-col overflow-hidden" style={{width,height:274}}>
          <Bridge sourceTitle="Proba" forkedAt="2026-12-27T05:50:00Z" notice={null}
            onReadMain={()=>window.hits.push("read")} onSendToMain={()=>window.hits.push("draft")}/>
          <div className="flex-1 min-h-0"/>
          <div className="shrink-0 p-3"><Textarea rows={2} defaultValue="Review notes" /></div>
        </main>)
      }
      window.__ready = true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{initialCss:await onboardingBrowserCss(),viewport:{width:368,height:274},theme:"dark"})
  const issues=[]
  for(const [index,lang] of ["en","de","ar"].entries()){
    await page.evaluate(locale=>Reflect.get(window,"show")(locale,368),lang)
    await page.locator("main[lang="+lang+"]").waitFor()
    await page.evaluate(()=>document.fonts.ready.then(()=>true))
    const result=await page.evaluate(()=>{
      const note=document.querySelector("main p")!, editor=document.querySelector("textarea")!
      return {width:note.clientWidth, bottom:editor.getBoundingClientRect().bottom, buttons:[...document.querySelectorAll("main button")].every(b=>b.scrollWidth<=b.clientWidth+1&&b.getBoundingClientRect().bottom<=innerHeight)}
    })
    t.diagnostic(JSON.stringify({lang,...result}))
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/side-room-"+(index+1)+".png"})
    if(result.width<280||result.bottom>274||!result.buttons) issues.push(lang)
    await page.getByTestId("codevalanche-studio-side-chat-read-main").press("Enter")
    await page.keyboard.press("Tab")
    await page.keyboard.press("Enter")
    await page.keyboard.press("Tab")
    assert.equal(await page.locator("textarea").evaluate(n=>n===document.activeElement),true)
  }
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"hits")),Array(3).fill(["read","draft"]).flat())
  assert.deepEqual(issues,[])
})
