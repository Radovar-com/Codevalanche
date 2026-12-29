import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Returning from an artifact by keyboard finds the same copy in a long filtered list", async t => {
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioArtifactsPane} from "@/app/studio/_components/CodevalancheStudioArtifactsPane"
      import {CodevalancheStudioArtifactsProvider} from "@/app/studio/_components/CodevalancheStudioArtifactsContext"
      const createdAt="2026-12-22T10:00:00Z"
      const row=(path,conversationId="main")=>({path,conversationId,agent:"codex",createdAt,missing:false,modifiedAt:createdAt,size:24,
        ...(conversationId==="main"?{}:{fromAgentCopy:true})})
      const documents=[row("notes.txt"),...Array.from({length:22},(_,n)=>row("report-"+(n+1)+".txt")),
        row("report.txt","chat-a"),row("report.txt","chat-b")]
      window.writes=[]
      window.fetch=async (url,init)=>{
        if((init?.method??"GET")!=="GET"){window.writes.push(String(url));return new Response("",{status:405})}
        const query=new URL(String(url?.url??url),"http://studio.local").searchParams
        const path=query.get("path")
        if(!path)return Response.json({ok:true,workspaceId:"shop",documents,pages:[],boards:[],canOpenExternally:false})
        const source=query.get("artifactFromCopy")?query.get("artifactConversationId"):"project"
        return Response.json({ok:true,workspaceId:"shop",document:{path,kind:"text",title:path,missing:false,modifiedAt:null,content:"Invoice report from "+source}})
      }
      createRoot(document.getElementById("root")).render(
        <CodevalancheStudioArtifactsProvider workspaceId="shop" workspaceRoot="/shop" conversationId="main" visible paneOpen onOpen={()=>{}} onShowInFiles={()=>{}}>
          <div style={{display:"flex",flexDirection:"column",width:380,height:530}}>
            <CodevalancheStudioArtifactsPane controls={<button>Close panel</button>}/>
          </div>
        </CodevalancheStudioArtifactsProvider>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:400,height:550},
  })
  const search=page.getByTestId("artifacts-search")
  const rows=page.getByTestId("artifact-row")
  const list=page.getByTestId("artifacts-all")
  const back=page.getByTestId("artifacts-breadcrumb").getByRole("button").first()
  async function shot(n:number){
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-artifacts-"+n+".png",animations:"disabled"})
  }
  await search.fill("report")
  assert.equal(await rows.count(),24)
  const observed=[]
  for(const [index,chat] of ["chat-b","chat-a"].entries()){
    const key=JSON.stringify([chat,"report.txt"])
    const target=page.locator(`[data-testid="artifact-row"][data-artifact-key='${key}']`).getByRole("button").first()
    await target.scrollIntoViewIfNeeded()
    await target.focus()
    assert.ok(await list.evaluate(el=>el.scrollTop>0))
    await shot(index*3+1)
    await page.keyboard.press("Enter")
    await page.getByText("Invoice report from "+chat).waitFor()
    await shot(index*3+2)
    assert.ok(await back.evaluate(el=>document.activeElement===el))
    await page.keyboard.press("Enter")
    await target.waitFor({state:"attached"})
    await shot(index*3+3)
    assert.equal(await search.inputValue(),"report")
    assert.equal(await rows.count(),24)
    observed.push(await target.evaluate(el=>{
      const box=el.getBoundingClientRect()
      const pane=el.closest('[data-testid="artifacts-all"]')!.getBoundingClientRect()
      return {focused:document.activeElement===el,visible:box.top>=pane.top-1&&box.bottom<=pane.bottom+1}
    }))
  }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"writes")),[])
  assert.deepEqual(observed,[{focused:true,visible:true},{focused:true,visible:true}])
})
