import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("the turn keeps the result in view and opens long raw warnings in place with Enter and Space", async t => {
  const long = [
    "`[features].multi_agent` is deprecated. It still controls the V1 fallback when the new experience is unavailable.",
    "Review the local settings before switching profiles. Changes to the fallback apply the next time this session starts.",
    "Configuration source: profiles/desktop/settings.toml",
  ].join("\n")
  const other = "No se pudo leer el archivo de configuración. Se conservaron las opciones actuales. Consulta los detalles antes de continuar. " +
    "Directorio: " + "abc".repeat(34)
  const brief = "The cache is read-only."
  const result = "The run ended without producing an answer. Try again."
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import {createRoot} from "react-dom/client"
      import {AgentTurnActivity} from "@/app/studio/_components/CodevalancheAgentTurnActivity"
      function Turn({id, text, answer, notice}){
        const narration = {id,kind:"warning",text,beforeStepId:null,notice}
        const timeline = {omittedNarrationCount:0,omittedStepCount:0,items:[
          {type:"narration",id,narration},
          {type:"text",id:id+"-last",start:0,text:answer},
        ]}
        return <AgentTurnActivity timeline={timeline} runId={id}
          finished={{line:"",steps:[],planOpen:false}}
          renderText={piece=><p data-testid="answer">{piece.text}</p>}/>
      }
      createRoot(document.getElementById("root")).render(
        <main className="space-y-6 p-5">
          <Turn id="one" text={${JSON.stringify(long)}} answer={${JSON.stringify(result)}}/>
          <Turn id="two" text={${JSON.stringify(brief)}} answer="The report is ready."/>
          <Turn id="three" text={${JSON.stringify(other)}} answer="Revisa los cambios."/>
          <Turn id="four" text={${JSON.stringify(long)}} notice="connectors_unavailable" answer=""/>
        </main>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:390,height:660},language:"en",theme:"light",
  })
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-warning-"+n+".png",animations:"disabled"})
  }
  const warnings = page.getByTestId("codevalanche-agent-run-warning")
  const answer = page.getByTestId("answer").first()
  await warnings.nth(3).waitFor()
  await shot(1)
  assert.equal(await answer.innerText(),result)
  assert.ok((await warnings.nth(1).innerText()).includes(brief))
  assert.equal(await warnings.nth(1).getByRole("button").count(),0)
  assert.equal(await warnings.nth(3).getByRole("button").count(),0)
  assert.ok(!(await warnings.nth(3).innerText()).includes(long))
  const positions = await warnings.evaluateAll(rows=>rows.map(row=>row.getBoundingClientRect().height))
  assert.ok(positions[0]! <= 52 && positions[2]! <= 52, "long warnings crowd out the result: "+positions.join(", "))
  for(const [index,content] of [[0,long],[2,other]] as const){
    const row = warnings.nth(index)
    const toggle = row.getByRole("button",{name:/Warning/})
    assert.equal(await toggle.getAttribute("aria-expanded"),"false")
    await toggle.press("Enter")
    await shot(index===0 ? 2 : 4)
    assert.equal(await toggle.getAttribute("aria-expanded"),"true")
    assert.ok((await row.innerText()).includes(content))
    assert.ok((await row.boundingBox())!.height > positions[index]!)
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth))
    assert.equal(await answer.innerText(),result)
    await page.keyboard.press("Space")
    assert.equal(await toggle.getAttribute("aria-expanded"),"false")
    assert.ok(await toggle.evaluate(el=>document.activeElement===el))
    assert.equal((await row.boundingBox())!.height,positions[index])
    if(index===0) await shot(3)
  }
  assert.deepEqual(errors,[])
})

test("dark chat at 680px keeps the end of a one-paragraph warning available without changing the last line", async t => {
  const raw = "`[features].multi_agent` is deprecated. It still controls the V1 fallback when multi-agent support is unavailable. " +
    "Update the profile to use the new settings before the next release. Check the configuration guide for migration details. " +
    "The current value was ignored for this session."
  const result = "The run ended without producing an answer. Try again."
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import {createRoot} from "react-dom/client"
      import {AgentRunNarrationRow} from "@/app/studio/_components/CodevalancheAgentRunSteps"
      createRoot(document.getElementById("root")).render(
        <main className="p-5">
          <ol className="-mx-2 mb-2">
            <AgentRunNarrationRow narration={{id:"notice",kind:"warning",text:${JSON.stringify(raw)},beforeStepId:null}}/>
          </ol>
          <p>{${JSON.stringify(result)}}</p>
        </main>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:680,height:320},language:"en",theme:"dark",
  })
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-warning-"+n+".png",animations:"disabled"})
  }
  const row = page.getByTestId("codevalanche-agent-run-warning")
  const line = page.getByText(result,{exact:true})
  await line.waitFor()
  await shot(5)
  const originalY = (await line.boundingBox())!.y
  const toggle = row.getByRole("button",{name:/Warning/})
  assert.equal(await toggle.count(),1)
  await toggle.press("Enter")
  await shot(6)
  assert.ok((await row.innerText()).includes(raw))
  assert.ok((await line.boundingBox())!.y > originalY)
  await page.keyboard.press("Space")
  await shot(7)
  assert.equal((await line.boundingBox())!.y,originalY)
  const arrow = toggle.locator('[data-slot="disclosure-chevron"]')
  const initial = (await arrow.boundingBox())!
  const clickArrow = () => page.mouse.click(initial.x+initial.width/2,initial.y+initial.height/2)
  await clickArrow()
  await shot(8)
  assert.equal(await toggle.getAttribute("aria-expanded"),"true")
  const expanded = (await arrow.boundingBox())!
  await clickArrow()
  await shot(9)
  assert.deepEqual([expanded.x-initial.x,expanded.y-initial.y,await toggle.getAttribute("aria-expanded")],[0,0,"false"])
  assert.deepEqual(errors,[])
})
