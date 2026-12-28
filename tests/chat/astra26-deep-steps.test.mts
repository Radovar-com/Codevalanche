import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("two failed actions keep separate outcomes, target, original names and output with keyboard access", async t => {
  const names = ["computer_list_apps","computer_begin_session notepad"]
  const reply = "I couldn't use computer_begin_session. No file was saved."
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import {createRoot} from "react-dom/client"
      import {AgentTurnActivity} from "@/app/studio/_components/CodevalancheAgentTurnActivity"
      const steps = ${JSON.stringify(names)}.map((label,index)=>({
        id:"step-"+index,kind:"computer_use",toolName:label.split(" ")[0],label,status:"failed",
        durationMs:index ? 1300 : 240,exitCode:null,outputHidden:false,
        output:index ? {lines:["Session unavailable."],omittedLineCount:0,omitted:"after"} : null,
      }))
      const timeline = {omittedNarrationCount:0,omittedStepCount:0,items:[
        {type:"group",family:"computer",id:"group",steps},
        {type:"text",id:"last",text:${JSON.stringify(reply)},start:0},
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
    initialCss:await onboardingBrowserCss(),viewport:{width:680,height:360},language:"en",theme:"dark",
  })
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-steps-"+n+".png",animations:"disabled"})
  }
  const rows = page.getByTestId("codevalanche-agent-run-step")
  const failed = page.getByTestId("codevalanche-agent-run-step-failed")
  const answers = page.getByTestId("answer")
  await rows.nth(1).waitFor()
  await shot(1)
  const labels = await rows.allInnerTexts()
  assert.deepEqual(await failed.allInnerTexts(),["Failed","Failed"])
  assert.equal(await answers.innerText(),reply)
  await page.setViewportSize({width:390,height:400})
  await shot(2)
  assert.deepEqual(await rows.evaluateAll(nodes=>nodes.map(el=>el.getAttribute("data-step-outcome"))),["failed","failed"])
  assert.equal(await rows.getByRole("button").count(),2,"each action opens to its exact name, even without output")
  assert.ok(labels.every(label=>label.includes("Computer use") && !label.includes("computer_")))
  assert.notEqual(labels[0],labels[1])
  assert.match(labels[1]!,/notepad/)
  const first = rows.first().getByRole("button")
  await first.press("Enter")
  await shot(3)
  assert.ok((await rows.first().innerText()).includes(names[0]!))
  await page.keyboard.press("Space")
  await page.keyboard.press("ArrowDown")
  const next = rows.nth(1).getByRole("button")
  assert.ok(await next.evaluate(el=>document.activeElement===el))
  await page.keyboard.press("Enter")
  await shot(4)
  assert.ok((await rows.nth(1).innerText()).includes(names[1]!))
  assert.equal(await rows.getByTestId("codevalanche-agent-run-step-output").innerText(),"Session unavailable.")
  assert.deepEqual(await failed.allInnerTexts(),["Failed","Failed"])
  assert.equal(await answers.innerText(),reply)
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth))
  await page.keyboard.press("Space")
  assert.equal(await next.getAttribute("aria-expanded"),"false")
  assert.deepEqual(errors,[])
})

test("the translated step preserves commands, filenames, descriptions and full selectable tool details", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB},
    entry:`
      import {createRoot} from "react-dom/client"
      import {AgentRunStepRow} from "@/app/studio/_components/CodevalancheAgentRunSteps"
      const items = [
        ["command","check_data","check_data"],
        ["file_read","daily_report","daily_report"],
        ["tool","check_data","check_data_next"],
        ["tool","check_data","check_data","Verifică importul"],
        ["browser","browser_open_tab","browser_open_tab report_2"],
        ["computer_use","computer_begin_session","computer_begin_session notepad"],
      ]
      createRoot(document.getElementById("root")).render(
        <ol className="p-5">
          {items.map(([kind,toolName,label,description],i)=>
            <AgentRunStepRow key={i} open={i===5} onToggle={()=>{}}
              step={{id:"s"+i,kind,toolName,label,description,status:"failed",durationMs:null,
                exitCode:null,output:null,outputHidden:false}}/>)}
        </ol>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:390,height:360},language:"ro",theme:"light",
  })
  const rows = page.getByTestId("codevalanche-agent-run-step")
  await rows.nth(5).waitFor()
  if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-steps-5.png",animations:"disabled"})
  const labels = await rows.getByTestId("codevalanche-agent-run-step-label").allTextContents()
  assert.deepEqual(labels.slice(0,4),["check_data","daily_report","check_data_next","Verifică importul"])
  assert.ok(labels[4]!.includes("report_2") && !labels[4]!.includes("browser_open_tab"))
  assert.ok(labels[5]!.includes("notepad") && !labels[5]!.includes("computer_begin_session"))
  assert.equal(await rows.nth(5).getByTestId("codevalanche-agent-run-step-failed").innerText(),"Eșuat")
  assert.ok(await rows.nth(5).getByTestId("codevalanche-agent-run-step-label").evaluate(el=>{
    const text = el.firstChild!
    const start = text.textContent!.indexOf("notepad")
    const range = document.createRange()
    range.setStart(text,start)
    range.setEnd(text,start+"notepad".length)
    const target = range.getBoundingClientRect()
    const box = el.getBoundingClientRect()
    return target.left>=box.left-1 && target.right<=box.right+1
  }),"the target still fits beside the translated category")
  const raw = rows.nth(5).getByText("computer_begin_session notepad",{exact:true})
  assert.equal(await raw.evaluate(el=>{
    const selection = getSelection()!
    selection.selectAllChildren(el)
    return selection.toString()
  }),"computer_begin_session notepad")
  assert.deepEqual(errors,[])
})
