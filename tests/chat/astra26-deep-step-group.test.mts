import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("one unresolved failure reads once across group folds and a successful retry stays separate", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import {createRoot} from "react-dom/client"
      import {AgentTurnActivity} from "@/app/studio/_components/CodevalancheAgentTurnActivity"
      const steps = ["Export invoices","Export receipts","Export receipts"].map((label,index)=>({
        id:"s"+index,kind:"tool",label,status:index===2?"done":"failed",exitCode:null,
        durationMs:1300,outputHidden:false,output:{lines:[["No invoice folder","Busy","Done"][index]],omittedLineCount:0,omitted:"after"}
      }))
      const timeline = {omittedNarrationCount:0,omittedStepCount:0,items:[
        {type:"group",family:"tool",id:"export",steps},
        {type:"text",id:"last",text:"Receipts exported. Invoices still need a folder.",start:0},
      ]}
      createRoot(document.getElementById("root")).render(
        <main className="p-5">
          <AgentTurnActivity timeline={timeline} runId="sample" finished={{line:"Worked for 4s",steps:[],planOpen:false}}
            renderText={piece=><p>{piece.text}</p>}/>
        </main>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:520,height:320},language:"en",theme:"dark",
  })
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-step-group-"+n+".png",animations:"disabled"})
  }
  const turn = page.getByTestId("studio-chat-message-run-duration")
  const group = page.getByTestId("codevalanche-agent-turn-activity-group")
  const rows = page.getByTestId("codevalanche-agent-run-step")
  const outcomes = () => rows.evaluateAll(items=>items.map(row=>row.getAttribute("data-step-outcome")))
  const alerts = () => page.locator('[data-testid="codevalanche-agent-turn-activity-failed"] svg:visible,[data-testid="codevalanche-agent-run-step-failed"] svg:visible').count()
  const summary = group.getByTestId("codevalanche-agent-turn-activity-failed")
  const tone = () => summary.evaluate(el=>getComputedStyle(el).color)
  await turn.waitFor()
  await shot(1)
  assert.deepEqual(await outcomes(),["failed","retried"])
  assert.equal(await alerts(),1)
  await turn.press("Enter")
  await shot(2)
  assert.deepEqual(await outcomes(),["failed","retried","done"])
  assert.equal(await group.getAttribute("data-group-failed-count"),"1")
  const detailed = await alerts()
  const toggle = group.locator(":scope > button")
  assert.equal(await summary.innerText(),"1 failed")
  const detailedTone = await tone()
  const failureTone = await rows.first().getByTestId("codevalanche-agent-run-step-failed").evaluate(el=>getComputedStyle(el).color)
  const arrowX = async () => (await toggle.locator('[data-slot="disclosure-chevron"]').boundingBox())!.x
  const openX = await arrowX()
  await toggle.press("Space")
  await shot(3)
  assert.equal(await rows.count(),0)
  assert.equal(await alerts(),1)
  assert.equal(await group.getAttribute("data-group-failed-count"),"1")
  assert.equal(await summary.innerText(),"1 failed")
  assert.equal(await tone(),failureTone)
  const foldedX = await arrowX()
  await page.keyboard.press("Enter")
  await rows.first().getByRole("button").press("Enter")
  await shot(4)
  assert.equal(await rows.first().getByTestId("codevalanche-agent-run-step-output").innerText(),"No invoice folder")
  assert.equal(await rows.nth(1).getByTestId("codevalanche-agent-run-step-quiet-outcome").innerText(),"Retried")
  assert.equal(await rows.first().getByTestId("codevalanche-agent-run-step-failed").innerText(),"Failed")
  assert.deepEqual(errors,[])
  assert.deepEqual([detailed,await alerts()],[1,1])
  assert.notEqual(detailedTone,failureTone)
  assert.equal(openX,foldedX)
})
