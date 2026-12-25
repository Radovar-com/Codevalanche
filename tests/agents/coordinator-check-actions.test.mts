import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

test("work that did not pass shows every problem, its proof, and what the owner can do about it", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: { "next/link": "const React=require('react');module.exports=React.forwardRef((p,ref)=>React.createElement('a',{...p,ref}))" },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react'
      import {createRoot} from 'react-dom/client'
      import {CodevalancheStudioCoordinatorContext as Context} from '@/app/studio/_components/codevalancheStudioCoordinatorContext'
      import {CodevalancheStudioAgentBands as Bands} from '@/app/studio/_components/CodevalancheStudioAgentBands'
      window.sent=[];window.opened=[];crypto.randomUUID??=()=>'11111111-1111-4111-8111-111111111111'
      window.fetch=async(url,init)=>{window.sent.push(JSON.parse(init?.body??'null'));return new Response(JSON.stringify({ok:true,data:{started:true}}),{status:200,headers:{'content-type':'application/json'}})}
      const root=createRoot(document.getElementById('root'))
      const base={assignmentId:'task',assignmentRevision:4,conversationId:'worker',title:'Adaugă PayPal',state:'done_not_verified',ownerStatus:{group:'needs_owner',ownerNeed:'accept_or_send_back'}}
      const reviewer={assignmentId:'rev',assignmentRevision:1,conversationId:'review-thread',title:'Verificare',state:'finished'}
      const review={outcome:'failed',verification:'failed',note:'Lipsește totalul.',round:3,correctionsEnded:true,evidence:{kind:'review',covers:'Se poate plăti cu PayPal.',verifier:'rev',
        candidateModel:'claude:claude-sonnet-5-5',verifierModel:'codex:gpt-6-luna',candidateCommit:'a123'.repeat(10),targetSha:'b678'.repeat(10),review:'Am citit schimbarea.',problems:['Totalul nu se recalculează.','Rândul cu cardul s-a mutat.'],endedAtMs:1766400000000}}
      const command={outcome:'failed',verification:'failed',note:'Testele pică.',round:3,canRepeat:true,evidence:{kind:'command',command:'npm test',exitCode:1,covers:'Testele trec.',tests:{passed:12,failed:1,skipped:2}}}
      window.show=(what)=>{
        const check=what==='review'?review:what==='running'?{...command,canRepeat:undefined,checking:true}:command
        root.render(<Context.Provider value={{workspaceId:'w',conversationId:'coord',refresh(){},openThread:id=>window.opened.push(id),overview:{tasks:[{...base,check,noVerifier:what==='command'},reviewer]}}}>
          <div style={{padding:16}}><Bands conversationId="worker"/></div></Context.Provider>)
      }
      window.show('review')
      window.__ready=true`,
  })
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { browser, language: "ro", viewport: { width: 660, height: 640 }, initialCss: await motionRegressionCss() })
  page.setDefaultTimeout(5000)
  const picture = getEnvironment().CODEVALANCHE_CHECK_PICTURE
  const band = page.getByTestId("agent-band"), rows = page.getByTestId("agent-evidence-rows")
  const value = (id: string) => rows.locator(`[data-row="${id}"]`).innerText()

  await band.waitFor()
  assert.match(await band.innerText(), /Lucrarea nu a trecut verificarea/)
  assert.deepEqual(await page.getByTestId("agent-check-problems").getByRole("listitem").allInnerTexts(), ["Totalul nu se recalculează.", "Rândul cu cardul s-a mutat."])
  assert.match(await page.getByTestId("agent-corrections-ended").innerText(), /de două ori/)
  assert.equal(await page.getByTestId("agent-check-repeat").count(), 0, "a review is not a command to run again")
  await page.getByTestId("agent-evidence-open").click()
  assert.match(await value("reviewer"), /GPT/i)
  assert.match(await value("author"), /Sonnet/)
  assert.equal(await value("covers"), "Se poate plăti cu PayPal.")
  assert.equal(await value("revision"), "a123a123a123")
  assert.ok((await value("time")).trim())
  if (picture) await page.screenshot({ path: `${picture}-review.png` })
  await page.getByTestId("agent-evidence-open-review").click()
  assert.deepEqual(await page.evaluate(() => (window as any).opened), ["review-thread"])
  await page.keyboard.press("Escape")

  await page.evaluate(() => (window as any).show("command"))
  assert.match(await page.getByTestId("agent-no-verifier").innerText(), /Verificare independentă indisponibilă/)
  await page.getByTestId("agent-evidence-open").click()
  assert.equal(await value("tests"), "12 trecute, 1 picate, 2 sărite")
  assert.match(await value("where"), /acest calculator/)
  await page.keyboard.press("Escape")
  await rows.waitFor({ state: "hidden" })
  if (picture) await page.screenshot({ path: `${picture}-command.png` })
  await page.getByTestId("agent-check-repeat").click()
  await page.waitForFunction(() => (window as any).sent.some((body: any) => body?.taskAction))
  const actions = await page.evaluate(() => (window as any).sent.filter((body: any) => body?.taskAction))
  assert.equal(actions.length, 1)
  const [sent] = actions
  assert.equal(sent.taskAction, "repeat_check")
  assert.equal(sent.assignmentId, "task")

  await page.evaluate(() => (window as any).show("running"))
  await page.getByTestId("agent-check-running").waitFor()
  assert.equal(await page.getByTestId("agent-check-repeat").count(), 0)
  assert.deepEqual(errors, [])
})
