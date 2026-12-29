import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Artifacts with only boards finds unaccented words and offers Show all after a miss", async t => {
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioArtifactsPane} from "@/app/studio/_components/CodevalancheStudioArtifactsPane"
      import {CodevalancheStudioArtifactsProvider} from "@/app/studio/_components/CodevalancheStudioArtifactsContext"
      const board={boardId:"b1",title:"Plan Școală",version:1,frames:[],notes:[]}
      window.writes=[]
      window.fetch=async (url,init)=>{
        if((init?.method??"GET")!=="GET"){window.writes.push(String(url));return new Response("",{status:405})}
        return Response.json({ok:true,workspaceId:"shop",documents:[],pages:[],boards:[board],canOpenExternally:false})
      }
      createRoot(document.getElementById("root")).render(
        <CodevalancheStudioArtifactsProvider workspaceId="shop" workspaceRoot="/shop" conversationId="main" visible paneOpen onOpen={()=>{}} onShowInFiles={()=>{}}>
          <div style={{display:"flex",flexDirection:"column",width:380,height:420}}>
            <CodevalancheStudioArtifactsPane controls={null}/>
          </div>
        </CodevalancheStudioArtifactsProvider>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:400,height:440},
  })
  const search=page.getByTestId("artifacts-search")
  const board=page.getByRole("button",{name:/Plan Școală/})
  const empty=page.getByTestId("artifacts-no-match")
  const reset=empty.getByRole("button",{name:"Show all",exact:true})
  const observed: [string,boolean,boolean,boolean][]=[]
  async function read(n:number){
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-boards-"+n+".png",animations:"disabled"})
    observed.push([await search.inputValue(),await board.isVisible(),
      await empty.getByText("No artifacts match",{exact:true}).isVisible(),await reset.isVisible()])
  }
  await board.waitFor()
  for(const [index,query] of ["Școală","scoala","scoala plan","missing"].entries()){
    await search.fill(query)
    await read(index+1)
  }
  if(await reset.isVisible())await reset.press("Enter")
  await read(5)
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(errors,[])
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"writes")),[])
  assert.deepEqual(observed,[
    ["Școală",true,false,false],
    ["scoala",true,false,false],
    ["scoala plan",true,false,false],
    ["missing",false,true,true],
    ["",true,false,false],
  ])
})
