import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("the final cause in long failed output is reachable by keyboard without leaving the log", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import {createRoot} from "react-dom/client"
      import {AgentTurnActivity} from "@/app/studio/_components/CodevalancheAgentTurnActivity"
      const lines=[...Array.from({length:44},(_,i)=>"Inspecting record "+(i+1)),"Last record: destination is missing."]
      const steps=["Export invoices","Export receipts"].map((label,i)=>({
        id:"s"+i,kind:"tool",label,status:"failed",exitCode:null,durationMs:1200,
        outputHidden:false,output:{lines:i?["Printer offline"]:lines,omittedLineCount:0,omitted:"after"}
      }))
      const timeline={omittedNarrationCount:0,omittedStepCount:0,items:[
        {type:"group",family:"tool",id:"export",steps},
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
    initialCss:await onboardingBrowserCss(),viewport:{width:410,height:490},language:"en",theme:"dark",
  })
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/next-chat-log-"+n+".png",animations:"disabled"})
  }
  const buttons=page.getByTestId("codevalanche-agent-run-step").getByRole("button")
  await buttons.first().press("Enter")
  const log=page.getByTestId("codevalanche-agent-run-step-output")
  await log.waitFor()
  await page.keyboard.press("Tab")
  await shot(1)
  t.diagnostic(await page.evaluate(()=>document.activeElement?.outerHTML.slice(0,120)??"none"))
  assert.ok(await log.evaluate(el=>el===document.activeElement && el.scrollHeight>el.clientHeight))
  await page.keyboard.press("End")
  await page.waitForFunction(()=>{
    const el=document.querySelector('[data-testid="codevalanche-agent-run-step-output"]')!
    return document.activeElement!==el || el.scrollTop+el.clientHeight>=el.scrollHeight-1
  })
  await shot(2)
  assert.ok(await log.evaluate(el=>el===document.activeElement && el.scrollTop+el.clientHeight>=el.scrollHeight-1),
    "End should reveal the reason at the end of the current output")
  assert.match(await log.innerText(),/Last record: destination is missing\.$/)
  await page.keyboard.press("Shift+Tab")
  assert.ok(await buttons.first().evaluate(el=>el===document.activeElement))
  await page.keyboard.press("Space")
  await page.keyboard.press("ArrowDown")
  assert.ok(await buttons.last().evaluate(el=>el===document.activeElement))
  await page.keyboard.press("Enter")
  assert.equal(await log.innerText(),"Printer offline")
  assert.equal(await page.getByTestId("answer").innerText(),"The export did not finish.")
  await shot(3)
  assert.deepEqual(errors,[])
})
