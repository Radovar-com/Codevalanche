import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Artifacts Copy reflects the latest attempt on this document, including a refusal after success", async t => {
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioArtifactsView} from "@/app/studio/_components/CodevalancheStudioArtifactsPane"
      window.attempts=[]
      window.fetch=async()=>{throw Error("unexpected request")}
      const copyText=text=>new Promise((resolve,reject)=>window.attempts.push({text,resolve,reject}))
      const documents=["Totals.txt","Notes.txt"].map(path=>({path,conversationId:"c1",agent:"codex",
        createdAt:"2026-12-22T10:00:00Z",missing:false,modifiedAt:null,size:15}))
      function Host(){
        const [selected,open]=React.useState("Totals.txt")
        const file=selected?{path:selected,title:selected,kind:"text",modifiedAt:null,missing:false,
          content:selected==="Totals.txt"?"Invoice total 52":"Due next Friday"}:null
        const state={workspaceId:"shop",workspaceRoot:"/shop",conversationId:"c1",documents,file,selected,open,
          phase:"ready",error:null,canOpenExternally:false,refresh(){},showList:()=>open(null),isUnseen:()=>false,
          onShowInFiles(){},pages:[],selectedPage:null,selectedOrigin:{},openPage(){},openPageId(){}}
        return <div style={{display:"flex",flexDirection:"column",width:380,height:420}}>
          <CodevalancheStudioArtifactsView state={state} controls={null} copyText={copyText}/>
        </div>
      }
      createRoot(document.getElementById("root")).render(<Host/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:400,height:440},
  })
  const button=page.getByTestId("artifacts-copy-content")
  const error=page.getByText("Could not copy to the clipboard. Try again.",{exact:true})
  const observed: [string|null,string|null,boolean,boolean][]=[]
  async function finish(number:number,ok:boolean){
    await page.evaluate(([n,accepted])=>{
      const attempt=Reflect.get(window,"attempts")[Number(n)-1]
      if(accepted)attempt.resolve()
      else attempt.reject(new Error("synthetic refusal"))
    },[number,ok])
    await settled(page)
  }
  async function read(n:number){
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-copy-"+n+".png",animations:"disabled"})
    observed.push([await button.getAttribute("aria-label"),await button.getAttribute("title"),
      (await button.getAttribute("data-copied"))==="true",await error.isVisible()])
  }
  async function change(path:string,text:string){
    await page.getByTestId("artifacts-breadcrumb").getByRole("button").first().click()
    await page.locator(`[data-testid="artifact-row"][data-path="${path}"]`).getByRole("button").first().click()
    await page.getByText(text,{exact:true}).waitFor()
  }
  await button.click()
  await finish(1,true)
  await read(1)
  await button.press("Enter")
  await settled(page)
  await read(2)
  await finish(2,false)
  await read(3)
  await button.click()
  await button.click()
  await finish(4,true)
  await finish(3,false)
  await read(4)
  await button.click()
  await change("Notes.txt","Due next Friday")
  await finish(5,true)
  await read(5)
  await button.click()
  await change("Totals.txt","Invoice total 52")
  await button.click()
  await finish(7,true)
  await finish(6,false)
  await read(6)
  t.diagnostic(JSON.stringify(observed))
  const a="Invoice total 52", b="Due next Friday"
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"attempts").map((item:{text:string})=>item.text)),[a,a,a,a,a,b,a])
  assert.deepEqual(errors,[])
  const copied=["Copied","Copied",true,false],idle=["Copy","Copy",false,false],failed=["Copy","Copy",false,true]
  assert.deepEqual(observed,[copied,idle,failed,copied,idle,copied])
})
