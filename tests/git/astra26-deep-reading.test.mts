import assert from "node:assert/strict"
import test from "node:test"
import { prepareChangesPanel } from "../_helpers/gitChangesPanelFixture.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Delayed history failure and success cannot reclaim focus after the reader moves away", async t => {
  const rows=Array.from({length:51},(_,i)=>({sha:(1000000+i).toString().padEnd(40,"0"),
    subject:"Report "+(i+1),author:"Ana",createdAt:"2026-12-01T10:00:00Z"}))
  const gates=[Promise.withResolvers<void>(),Promise.withResolvers<void>()]
  let reads=0
  const mount=await prepareChangesPanel(t)
  const {page,calls,errors}=await mount(async ({query})=>{
    if(query.view!=="history")return
    if(!query.skip)return {body:{ok:true,history:rows.slice(0,50),more:true}}
    const n=reads++
    await gates[n]?.promise
    return n===0 ? {status:503,body:{ok:false}} : {body:{ok:true,history:[rows[50]],more:true}}
  })
  t.after(()=>{for(const gate of gates)gate.resolve()})
  await page.setViewportSize({width:360,height:480})
  await page.addStyleTag({content:await onboardingBrowserCss()})
  await page.locator("#root").evaluate(el=>{(el as HTMLElement).className="flex h-screen flex-col overflow-hidden"})
  await page.getByTestId("git-changes-summary").waitFor()
  await page.getByRole("tab",{name:"History"}).press("Enter")
  const rowsShown=page.getByTestId("git-history-row")
  const chosen=rowsShown.nth(49)
  const more=page.getByTestId("git-history-older")
  for(const [n,gate] of gates.entries()){
    await more.press("Enter")
    await page.locator('[data-testid="git-history-older"]:is(:disabled,[aria-disabled="true"])').waitFor()
    await page.keyboard.press("Enter")
    await page.keyboard.press("Shift+Tab")
    assert.ok(await chosen.evaluate(el=>document.activeElement===el))
    gate.resolve()
    if(n===0)await page.getByTestId("git-history").getByRole("alert").waitFor()
    else await rowsShown.nth(50).waitFor()
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/deep-reading-"+(n+1)+".png"})
    assert.ok(await chosen.evaluate(el=>document.activeElement===el))
    assert.equal(reads,n+1)
  }
  assert.equal(await rowsShown.count(),51)
  assert.equal(calls.filter(c=>c.method==="POST").length,0)
  assert.deepEqual(errors,[])
})
