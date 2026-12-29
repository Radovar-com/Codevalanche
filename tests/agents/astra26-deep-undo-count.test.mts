import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Selective undo has a stable, inactive destination with zero files and never submits the empty set",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/agentTurnJournalClient":`
        exports.readUndoChoices=async()=>({
          revision:"v9",selectable:[0,1,2],changes:[
            {path:"src/checkout.ts",kind:"modified"},
            {path:"src/tax.ts",fromPath:"lib/tax.ts",kind:"renamed"},
            {path:"tests/checkout.ts",kind:"created"}
          ]
        })`,
    },
    entry:`
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioTurnUndoSelection as Picker} from "@/app/studio/_components/CodevalancheStudioTurnUndoSelection"
      window.received=[]
      createRoot(document.getElementById("root")).render(
        <Picker workspaceId="test-only" runId="fixture" onConfirm={v=>window.received.push(v)}/>
      )
      window.__ready=true
    `
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:960,height:680},language:"en",theme:"dark"
  })
  page.setDefaultTimeout(5000)
  const shot=async(n:number)=>{
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-undo-count-"+n+".png",animations:"disabled"})
  }
  const pick=page.getByRole("button",{name:"Choose files to undo"})
  const dialog=page.getByTestId("turn-undo-selection")
  const boxes=dialog.getByRole("checkbox")
  const action=dialog.getByRole("button",{name:/^Undo selected changes/})
  const read=()=>page.evaluate(()=>Reflect.get(window,"received"))
  const zero:boolean[]=[]
  await pick.press("Enter")
  await boxes.last().waitFor()
  assert.equal(await boxes.count(),3)
  for(const n of [1,3]){
    if(n===3)await boxes.nth(1).press("Space")
    await shot(n)
    zero.push(await action.isVisible() && await action.isDisabled() && (await action.innerText()).includes("(0)"))
    if(await action.isVisible())await action.evaluate(el=>(el as HTMLButtonElement).click())
    assert.ok(await dialog.isVisible())
    assert.deepEqual(await read(),[])
    await boxes.nth(n===1?1:2).press("Space")
    assert.equal(await action.innerText(),"Undo selected changes (1)")
    assert.ok(await action.isEnabled())
    await shot(n+1)
  }
  await boxes.first().press("Space")
  assert.equal(await action.innerText(),"Undo selected changes (2)")
  await action.press("Enter")
  await dialog.waitFor({state:"detached"})
  assert.deepEqual(await read(),[{revision:"v9",indices:[0,2]}])
  await pick.press("Enter")
  await boxes.last().waitFor()
  await page.keyboard.press("Escape")
  await dialog.waitFor({state:"detached"})
  assert.equal((await read()).length,1)
  assert.deepEqual(errors,[])
  assert.deepEqual(zero,[true,true])
})
