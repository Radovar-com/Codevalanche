import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Browser Retry keeps keyboard access and distinguishes both server addresses at 320px",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheVisualProof":"exports.CodevalancheVisualProofOption=()=>null",
      "app/studio/_components/codevalancheStudioProjectLocalServers":
        "exports.createCodevalancheStudioProjectLocalServerReader=id=>signal=>window.readServers(id,signal)",
      "app/studio/_components/codevalancheStudioWorkspacePreviewRefresh":
        "exports.requestCodevalancheStudioWorkspacePreviewRefresh=()=>{}",
    },
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioBrowserLocalServersHome} from "@/app/studio/_components/CodevalancheStudioBrowserLocalServersHome"
      window.fetch=async()=>{throw Error("unexpected request")}
      window.opens=[]
      const server=port=>({id:"local-"+port,label:"localhost:"+port,detail:"http://localhost:"+port+"/",
        url:"http://localhost:"+port+"/",ports:[port],processName:"node.exe"})
      window.readServers=async id=>({servers:id==="atlas"&&window.recovered?[server(4123),server(4124)]:[],
        failed:id==="atlas"&&!window.recovered,launchServers:[],autoOpenUrl:null})
      function Host(){
        const [project,setProject]=React.useState("atlas")
        window.chooseProject=setProject
        return <div data-testid="pane" style={{display:"flex",flexDirection:"column",width:320,height:590}}>
          <CodevalancheStudioBrowserLocalServersHome key={project} workspaceId={project} previewSession={null}
            onOpenUrl={url=>window.opens.push(url)} onOpenPreviewTab={()=>window.opens.push("preview")}/>
        </div>
      }
      createRoot(document.getElementById("root")).render(<Host/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:830,height:610},
  })
  const home=page.getByTestId("codevalanche-browser-local-servers-home")
  const retry=home.getByRole("button",{name:"Retry",exact:true})
  const cards=home.getByTestId("codevalanche-browser-local-server-row")
  async function shot(n:number){
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-browser-"+n+".png",animations:"disabled"})
  }
  await retry.focus()
  await shot(1)
  await page.evaluate(()=>Reflect.set(window,"recovered",true))
  await page.keyboard.press("Enter")
  await cards.nth(1).waitFor()
  await shot(2)
  const focused=await home.evaluate(el=>el.contains(document.activeElement))
  const measurements=[]
  for(const [index,width] of [320,780].entries()){
    await page.getByTestId("pane").evaluate((el,w)=>el.style.width=w+"px",width)
    await shot(index+3)
    const dimensions=await cards.evaluateAll(rows=>rows.map(row=>{
      const name=row.querySelector<HTMLElement>('[data-slot="card-title"]')!
      const address=row.querySelector<HTMLElement>('[data-slot="card-description"]')!
      return {title:name.textContent,width:name.clientWidth,needed:name.scrollWidth,
        label:name.clientWidth>0&&name.scrollWidth<=name.clientWidth+1,
        address:address.clientWidth>0&&address.scrollWidth<=address.clientWidth+1,
        fits:row.scrollWidth<=row.clientWidth+1}
    }))
    measurements.push(...dimensions)
  }
  await cards.nth(1).press("Enter")
  await page.evaluate(()=>Reflect.get(window,"chooseProject")("brook"))
  await home.getByText("No local servers",{exact:true}).waitFor()
  await shot(5)
  t.diagnostic(JSON.stringify({focused,measurements}))
  assert.equal(await cards.count(),0)
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"opens")),["http://localhost:4124/"])
  assert.deepEqual(measurements.map(row=>row.title),["localhost:4123","localhost:4124","localhost:4123","localhost:4124"])
  assert.ok(measurements.every(row=>row.label&&row.address&&row.fits),"server names including ports must fit the card")
  assert.ok(focused,"a successful Retry must not strand the keyboard outside Browser")
})

test("Browser empty shows one refresh, announces one scan and preserves keyboard focus across retries",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheVisualProof":"exports.CodevalancheVisualProofOption=()=>null",
      "app/studio/_components/codevalancheStudioWorkspacePreviewRefresh":"exports.requestCodevalancheStudioWorkspacePreviewRefresh=()=>{}",
      "lib/ui/browserTimer":"exports.startVisibleCompletionScheduledBrowserPoll=task=>{void task();return ()=>{}}",
      "app/studio/_components/codevalancheStudioProjectLocalServers":
        "exports.createCodevalancheStudioProjectLocalServerReader=id=>signal=>window.readServers(id,signal)",
    },
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioBrowserLocalServersHome} from "@/app/studio/_components/CodevalancheStudioBrowserLocalServersHome"
      window.unexpected=[]
      window.fetch=async()=>{window.unexpected.push("fetch");throw Error("unexpected request")}
      window.reads=[]
      const server={id:"local-4124",label:"localhost:4124",detail:"http://localhost:4124/",
        url:"http://localhost:4124/",ports:[4124],processName:"node.exe"}
      window.readServers=(id,signal)=>new Promise(resolve=>{
        window.reads.push(id)
        window.answer=result=>{
          window.answer=null
          if(signal.aborted)window.unexpected.push("aborted")
          resolve({servers:result==="ok"?[server]:[],failed:result==="failed",launchServers:[],autoOpenUrl:null})
        }
      })
      function Host(){
        const [preview,setPreview]=React.useState(false)
        window.preview=()=>setPreview(true)
        const id=preview?"brook":"atlas"
        return <>
          <button data-testid="outside">Outside</button>
          <div data-testid="pane" style={{display:"flex",flexDirection:"column",width:320,height:560}}>
            <CodevalancheStudioBrowserLocalServersHome key={id} workspaceId={id}
              previewSession={preview?{workspaceId:id,status:"running",url:"http://localhost:5201/"}:null}
              onOpenUrl={url=>window.unexpected.push(url)} onOpenPreviewTab={()=>window.unexpected.push("preview")}/>
          </div>
        </>
      }
      createRoot(document.getElementById("root")).render(<Host/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:830,height:610},
  })
  const home=page.getByTestId("codevalanche-browser-local-servers-home")
  const outside=page.getByTestId("outside")
  const refresh=home.getByRole("button",{name:"Refresh local servers",exact:true})
  const retry=home.getByRole("button",{name:"Retry",exact:true})
  const empty=home.getByText("No local servers",{exact:true})
  const card=home.getByTestId("codevalanche-browser-local-server-row")
  const focused=()=>refresh.first().evaluate(el=>el===document.activeElement)
  const pending=()=>page.waitForFunction(()=>typeof Reflect.get(window,"answer")==="function")
  async function answer(result:"empty"|"failed"|"ok"){
    await pending()
    await page.evaluate(value=>Reflect.get(window,"answer")(value),result)
  }
  async function shot(n:number){
    if(getEnvironment().ASTRA_SHOTS)await page.screenshot({path:getEnvironment().ASTRA_SHOTS+'/next-emptyservers-'+n+'.png',animations:"disabled"})
  }
  await pending()
  await home.locator('[data-screen-loading] [role="status"]').waitFor()
  const loading=await home.getByRole("status").allTextContents()
  const initialControls=await refresh.count()
  await shot(1)

  await answer("empty")
  await empty.waitFor()
  await outside.focus()
  await page.keyboard.press("Tab")
  const entered=await focused()
  const distance=await home.evaluate(node=>{
    const message=node.querySelector("[data-screen-empty]")!
    const action=node.querySelector('button[aria-label="Refresh local servers"]')!
    return action.getBoundingClientRect().top-message.getBoundingClientRect().bottom
  })
  const narrow=await refresh.count()
  await shot(2)
  await page.getByTestId("pane").evaluate(el=>el.style.width="780px")
  await shot(3)
  const wide=await refresh.count()

  await page.keyboard.press("Enter")
  await answer("failed")
  await retry.waitFor()
  const failed={focused:await focused(),empty:await empty.count(),retry:await retry.count()}
  await page.keyboard.press("Tab")
  const onRetry=await retry.evaluate(el=>el===document.activeElement)
  await shot(4)
  await page.keyboard.press("Enter")
  await pending()
  const duringRetry=await focused()
  await answer("ok")
  await card.waitFor()
  const recovered={focused:await focused(),retry:await retry.count(),refresh:await refresh.count()}
  const green=card.locator('[data-slot="agent-status"][data-state="done"]')
  assert.equal(await green.count(),1)
  await shot(5)

  await page.keyboard.press("Enter")
  await answer("failed")
  await retry.waitFor()
  const retained=await card.count()
  const confirmedWhileStale=await green.count()
  await shot(6)
  await retry.press("Enter")
  await pending()
  await outside.focus()
  await answer("empty")
  await empty.waitFor()
  const late={outside:await outside.evaluate(el=>el===document.activeElement),cards:await card.count(),retry:await retry.count()}
  await shot(7)

  await page.evaluate(()=>Reflect.get(window,"preview")())
  await pending()
  await home.getByTestId("codevalanche-browser-home-preview-row").waitFor()
  const preview=await home.getByRole("status").allTextContents()
  await shot(8)
  assert.equal(await home.getByTestId("codevalanche-browser-home-preview-row").locator('[data-slot="agent-status"][data-state="done"]').count(),1)
  await answer("empty")
  await refresh.first().waitFor()
  const finalPreview=await home.getByTestId("codevalanche-browser-home-preview-row").count()
  const reads=await page.evaluate(()=>Reflect.get(window,"reads"))
  t.diagnostic(JSON.stringify({loading,narrow,wide,entered,failed,onRetry,duringRetry,recovered,retained,late,preview,reads}))
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"unexpected")),[])
  assert.deepEqual(reads,["atlas","atlas","atlas","atlas","atlas","brook"])
  assert.deepEqual({initialControls,entered,onRetry,duringRetry,retained,finalPreview},
    {initialControls:0,entered:true,onRetry:true,duringRetry:true,retained:1,finalPreview:1})
  assert.deepEqual(failed,{focused:true,empty:0,retry:1})
  assert.deepEqual(recovered,{focused:true,retry:0,refresh:1})
  assert.deepEqual(late,{outside:true,cards:0,retry:0})
  assert.deepEqual(preview,["Loading..."])
  assert.equal(confirmedWhileStale,0,"a retained address is not proof of a running server")
  assert.ok(distance>=0 && distance<=20,"the command sits beside its empty message")
  assert.deepEqual({narrow,wide,loading},{narrow:1,wide:1,loading:["Scanning local servers"]})
})
