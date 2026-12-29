import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Browser keeps the active tab visible and Enter after closing a tab does not switch to the first page", async t => {
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioBrowserTabStrip} from "@/app/studio/_components/CodevalancheStudioBrowserTabChrome"
      import {openCodevalancheUserBrowserTab,selectCodevalancheUserBrowserTab,closeCodevalancheUserBrowserTab} from "@/app/studio/_components/codevalancheStudioUserBrowserTabsModel"
      window.fetch=async()=>{throw Error("unexpected request")}
      const pages=["January","February","March","April","May"]
      const initial=pages.reduce((state,name)=>openCodevalancheUserBrowserTab(state,
        {url:"https://reports.invalid/"+name},()=>name),{tabs:[],activeTabId:null,version:0})
      window.closedTabs=[]
      function App(){
        const [state,set]=React.useState(initial)
        function close(id){
          window.closedTabs.push(id)
          const remove=()=>set(prev=>closeCodevalancheUserBrowserTab(prev,id))
          if(window.delay)window.finish=remove
          else remove()
        }
        return <div style={{width:350}}>
          <CodevalancheStudioBrowserTabStrip tabs={state.tabs} activeTabId={state.activeTabId}
            onSelectTab={id=>set(prev=>selectCodevalancheUserBrowserTab(prev,id))}
            onCloseTab={close} onNewTab={()=>{throw Error("unexpected new tab")}}/>
          <input aria-label="Address" defaultValue="reports.invalid"/>
        </div>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:360,height:160},
  })
  const active=page.locator('[data-testid="codevalanche-browser-tab"][data-active="true"]')
  const address=page.getByRole("textbox",{name:"Address"})
  async function read(n:number){
    await settled(page)
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/next-right-tabclose-"+n+".png",animations:"disabled"})
    return active.evaluate(tab=>{
      const strip=tab.parentElement!.getBoundingClientRect(), box=tab.getBoundingClientRect()
      const label=tab.querySelector("button")!
      return {id:label.dataset.nativeTabId,focused:document.activeElement===label,
        visible:box.left>=strip.left-1&&box.right<=strip.right+1}
    })
  }
  await active.waitFor()
  const restored=await read(1)
  await active.getByRole("button").last().focus()
  await read(2)
  await page.keyboard.press("Enter")
  const closed=await read(3)
  await page.keyboard.press("Enter")
  const repeated=await read(4)
  // A later update must not pull the keyboard back from a different control.
  await page.evaluate(()=>Reflect.set(window,"delay",true))
  await active.getByRole("button").last().press("Enter")
  await address.focus()
  await page.evaluate(()=>Reflect.get(window,"finish")())
  const later=await read(5)
  t.diagnostic(JSON.stringify({restored,closed,repeated,later}))
  assert.deepEqual(errors,[])
  assert.ok(await address.evaluate(el=>document.activeElement===el))
  assert.deepEqual([restored.id,restored.visible,closed.id,closed.focused,closed.visible,repeated.id,later.id],
    ["May",true,"April",true,true,"April","March"])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"closedTabs")),["May","April"])
})
