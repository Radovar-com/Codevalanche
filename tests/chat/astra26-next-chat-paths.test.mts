import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("failed reads with no details distinguish the actual files even in a narrow chat", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import {createRoot} from "react-dom/client"
      import {AgentTurnActivity} from "@/app/studio/_components/CodevalancheAgentTurnActivity"
      const steps=["January.csv","February.csv"].map((file,i)=>({
        id:"s"+i,kind:"file_read",label:"financial-reports/customer-balances/2026/quarter-one/"+file,
        status:"failed",exitCode:null,durationMs:1200,outputHidden:false,output:null
      }))
      const timeline={omittedNarrationCount:0,omittedStepCount:0,items:[
        {type:"group",family:"explore",id:"export",steps},
        {type:"text",id:"last",text:"The export did not finish.",start:0},
      ]}
      createRoot(document.getElementById("root")).render(
        <main className="p-5">
          <AgentTurnActivity timeline={timeline} runId="sample" finished={{line:"Worked for 3s",steps:[],planOpen:false}}
            renderText={piece=><p data-testid="answer">{piece.text}</p>}/>
        </main>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:390,height:400},language:"en",theme:"dark",
  })
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/next-chat-paths-"+n+".png",animations:"disabled"})
  }
  const rows=page.getByTestId("codevalanche-agent-run-step")
  const labels=page.getByTestId("codevalanche-agent-run-step-label")
  await rows.nth(1).waitFor()
  const check=async()=>{
    assert.deepEqual(await rows.getByTestId("codevalanche-agent-run-step-failed").allInnerTexts(),["Failed","Failed"])
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    return labels.evaluateAll(nodes=>nodes.map(el=>{
      const r=document.createRange()
      const text=el.firstChild!
      r.setStart(text,text.textContent!.lastIndexOf("/")+1)
      r.setEnd(text,text.textContent!.length)
      const box=el.getBoundingClientRect()
      return Array.from(r.getClientRects()).every(rect=>rect.left>=box.left-1 && rect.right<=box.right+1 && rect.bottom<=box.bottom+1)
    }))
  }
  await shot(1)
  const narrow=await check()
  await page.setViewportSize({width:680,height:400})
  await shot(2)
  const broad=await check()
  assert.match(await labels.first().innerText(),/January\.csv$/)
  assert.match(await labels.last().innerText(),/February\.csv$/)
  assert.equal(await page.getByTestId("answer").innerText(),"The export did not finish.")
  assert.deepEqual({narrow,broad},{narrow:[true,true],broad:[true,true]})
  assert.deepEqual(errors,[])
})
