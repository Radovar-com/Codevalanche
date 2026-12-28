import assert from "node:assert/strict"
import test from "node:test"
import { prepareChangesPanel } from "../_helpers/gitChangesPanelFixture.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("History keyboard paging keeps Retry in reach and continues at the first new commit after an overlapping page", async t => {
  const rows = Array.from({length:52}, (_,i) => ({
    sha:(1000000+i).toString().padEnd(40,"0"), subject:"Delivery review "+(i+1), author:"Ana", createdAt:"2026-12-01T10:00:00Z",
  }))
  const gates = [Promise.withResolvers<void>(),Promise.withResolvers<void>()]
  let olderReads = 0
  const mount = await prepareChangesPanel(t)
  const {page,calls,errors} = await mount(async ({query}) => {
    if (query.view === "commit-files") return {body:{ok:true,commit:{sha:query.sha,filesChanged:0,linesAdded:0,linesDeleted:0,files:[]}}}
    if (query.view !== "history") return
    if (!query.skip) return {body:{ok:true,history:rows.slice(0,50),more:true}}
    const n = olderReads++
    await gates[n]?.promise
    return n === 0 ? {status:503,body:{ok:false}} : {body:{ok:true,history:rows.slice(49),more:false}}
  })
  t.after(() => {for (const gate of gates) gate.resolve()})
  await page.setViewportSize({width:360,height:480})
  await page.addStyleTag({content:await onboardingBrowserCss()})
  await page.locator("#root").evaluate(el => {(el as HTMLElement).className="flex h-screen flex-col overflow-hidden"})
  await page.getByTestId("git-changes-summary").waitFor()
  await page.getByRole("tab",{name:"History"}).press("Enter")
  const row=page.getByTestId("git-history-row")
  const more=page.getByTestId("git-history-older")
  const focused=(el:Element)=>el===document.activeElement && el.contains(document.elementFromPoint(el.getBoundingClientRect().left+8,el.getBoundingClientRect().top+8))
  async function shot(n:number) {
    if (shotsFolder) await page.screenshot({path:shotsFolder+"/deep-older-"+n+".png",animations:"disabled"})
  }
  async function pending() {
    await page.locator('[data-testid="git-history-older"]:is(:disabled,[aria-disabled="true"])').waitFor()
  }
  await row.nth(49).press("Tab")
  assert.ok(await more.evaluate(focused))
  await shot(1)
  await page.keyboard.press("Enter")
  await pending()
  gates[0]!.resolve()
  await page.getByTestId("git-history").getByRole("alert").waitFor()
  assert.equal(await row.count(),50)
  const retry=await more.evaluate(focused)
  await shot(2)
  // Target Retry explicitly to collect the next transition even if the disabled button lost focus.
  await more.press("Enter")
  await pending()
  gates[1]!.resolve()
  await more.waitFor({state:"detached"})
  assert.equal(await row.count(),52)
  const firstAdded=await row.nth(50).evaluate(focused)
  await shot(3)
  await row.nth(50).press("Enter")
  await page.getByTestId("git-history-summary").waitFor()
  assert.equal(await page.getByTestId("git-history-commit").getAttribute("data-sha"),rows[50]!.sha)
  await page.getByTestId("git-history-back").press("Enter")
  await row.nth(50).waitFor()
  const back=await row.nth(50).evaluate(focused)
  await shot(4)
  t.diagnostic(JSON.stringify({retry,firstAdded,back}))
  assert.deepEqual(calls.filter(c=>c.query.view==="history").map(c=>c.query.skip),[undefined,"50","50"])
  assert.equal(calls.filter(c=>c.method==="POST").length,0)
  assert.deepEqual(errors,[])
  assert.deepEqual({retry,firstAdded,back},{retry:true,firstAdded:true,back:true})
})
