import assert from "node:assert/strict"
import test from "node:test"
import { prepareChangesPanel } from "../_helpers/gitChangesPanelFixture.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("the English history summary works for one file and for multiple files", async t => {
  const history = ["a","b"].map((id,index)=>({
    sha:id.repeat(40), author:"Ana", createdAt:"2026-12-01T10:00:00Z", subject:"Review note " + (index+1),
  }))
  const open = await prepareChangesPanel(t)
  const { page, errors } = await open(({query}) => {
    if (query.view === "history") return {body:{ok:true,history,more:false}}
    if (query.view !== "commit-files") return
    const files = ["notes.txt","example.txt"].slice(0,query.sha === history[0]!.sha ? 1 : 2)
    return {body:{ok:true,commit:{
      sha:query.sha,filesChanged:files.length,linesAdded:files.length,linesDeleted:0,
      files:files.map(path=>({path,added:1,deleted:0,originPath:null,binary:false})),
    }}}
  })
  await page.setViewportSize({width:320,height:520})
  await page.addStyleTag({content:await onboardingBrowserCss()})
  await page.locator("#root").evaluate(el=>{(el as HTMLElement).className="flex h-screen flex-col overflow-hidden"})
  await page.getByTestId("git-changes-summary").waitFor()
  await page.getByRole("tab",{name:"History"}).press("Enter")
  const labels = []
  for (const index of [0,1]) {
    await page.getByTestId("git-history-row").nth(index).press("Enter")
    labels.push(await page.getByTestId("git-history-summary").innerText())
    if (shotsFolder) await page.screenshot({path:shotsFolder+"/summary-en-"+(index+1)+".png"})
    await page.getByTestId("git-history-back").press("Enter")
  }
  assert.deepEqual(errors,[])
  assert.deepEqual(labels,["Files: 1 · +1 −0","Files: 2 · +2 −0"])
})
