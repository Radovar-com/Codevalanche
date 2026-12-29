import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import {loadCodevalancheLocaleBundle} from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("usage recovery stays with the reset time at every width, including when there is no alternative", async t => {
  const keys = ["conversationAdvisory.wait","conversationAdvisory.selectionDetail","conversationAdvisory.local","conversationAdvisory.switchProvider","core.viewUsage","core.dismissUsageLimitWarning"]
  const copy = {}
  for (const locale of ["en","de","ar"] as const) {
    const bundle = await loadCodevalancheLocaleBundle(locale)
    Object.assign(copy,{[locale]:Object.fromEntries(keys.map(k=>["studio."+k,bundle?.messages["studio."+k]]))})
  }
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":`
        const t=k=>(${JSON.stringify(copy)})[document.documentElement.lang][k] || k
        exports.useCodevalancheStudioLocalization=()=>({t})
        exports.translateCodevalancheStudio=t`,
      "app/studio/_components/codevalancheStudioExternalLinkOpen":"exports.handleCodevalancheStudioExternalLinkClick=e=>e.preventDefault()",
    },
    entry:`
      import {createRoot} from "react-dom/client"
      import {flushSync} from "react-dom"
      import {CodevalancheQuotaRecoveryRow as Row} from "@/app/studio/_components/CodevalancheQuotaRecoveryRow"
      import {CodevalancheStudioUsageLimitBanner as Limit} from "@/app/studio/_components/CodevalancheStudioUsageLimitBanner"
      import {CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS as column} from "@/app/studio/_components/codevalancheStudioChatPanelShared"
      const option=(id,driverId)=>({id,label:id,modelChoice:{driverId,connectionId:'test',harnessId:'codex'},providerStatus:'ready',harnessAvailability:[{harnessId:'codex',executable:true}]})
      const options=[{...option("creator-local:qwen","creator-local"),isLocalOfflineCapable:true},option("openai:two","openai")]
      const root=createRoot(document.getElementById("root"))
      const log=value=>document.title+=value+"|"
      document.title=""
      window.draw=(locale,start,end)=>{
        document.documentElement.lang=locale
        document.documentElement.dir=locale==="ar"?"rtl":"ltr"
        document.documentElement.classList.toggle("dark",locale!=="de")
        flushSync(()=>root.render(
          <main className="flex min-h-screen flex-col justify-end bg-[var(--cv-bg)] pb-4">
            <Row options={options.slice(start,end)} selectedModelId="codex:one" onSelectModel={log} onOpenModelPicker={()=>log("picker")}/>
            <div className="shrink-0 pt-3">
              <div className={column}>
                <Limit view={{severity:"reached",title:"OpenAI Codex weekly limit reached",resetText:"Resets Sat 1:03 AM",detail:"Runs pause and resume automatically.",usagePageUrl:"https://usage.invalid/"}} onDismiss={()=>log("dismiss")}/>
              </div>
            </div>
          </main>
        ))
      }
      window.draw("en",0,2)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{initialCss:await onboardingBrowserCss(),theme:"dark",language:"en",viewport:{width:1574,height:266}})
  const row=page.getByTestId("quota-recovery-actions")
  const limit=page.getByTestId("codevalanche-usage-limit-banner")
  const metrics=[]
  for(const [index,[locale,width,start,end]] of ([["en",1574,0,2],["de",390,0,2],["ar",340,0,2],["en",660,0,1],["en",660,1,2],["en",960,0,0]] as const).entries()){
    await page.setViewportSize({width,height:width<500?370:266})
    await page.evaluate(args=>Reflect.get(window,"draw")(...args),[locale,start,end])
    assert.equal(await row.getByRole("button").count(),end-start)
    assert.equal(await limit.getByRole("link").getAttribute("href"),"https://usage.invalid/")
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-reset-"+(index+1)+".png",animations:"disabled"})
    // The limit card slides in: measure it where it stops.
    await page.waitForFunction(()=>document.getAnimations().every(a=>a.playState==="finished"))
    const a=await row.boundingBox(),b=await limit.boundingBox()
    assert.ok(a && b)
    metrics.push({width,left:Math.round(a.x-b.x),extra:Math.round(a.width-b.width),gap:Math.round(b.y-a.y-a.height),
      fits:await row.evaluate(el=>[el,...el.querySelectorAll("button,span")].every(e=>e.scrollWidth<=e.clientWidth+1))})
    if(index===0){
      await row.getByRole("button").first().focus()
      await page.keyboard.press("Enter")
      await page.keyboard.press("Tab")
      await page.keyboard.press("Space")
      await limit.getByRole("button").press("Enter")
      assert.equal(await page.title(),"creator-local:qwen|picker|dismiss|")
    }
  }
  t.diagnostic(JSON.stringify(metrics))
  assert.deepEqual(errors,[])
  assert.ok(metrics.every(m=>Math.abs(m.left)<=1 && Math.abs(m.extra)<=1 && m.fits && m.gap>=0 && m.gap<=16))
})
