import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

test("mission evidence shows the Git comparison and advisory even when the pass expires", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: { "next/link": "module.exports=()=>null" },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react'
      import {createRoot} from 'react-dom/client'
      import {CodevalancheStudioCoordinatorContext as Context} from '@/app/studio/_components/codevalancheStudioCoordinatorContext'
      import {CodevalancheStudioAgentBands as Bands} from '@/app/studio/_components/CodevalancheStudioAgentBands'
      const root=createRoot(document.getElementById('root'))
      const evidence={kind:'command',command:'node --test',exitCode:0,candidateCommit:'a123'.repeat(10),targetSha:'b678'.repeat(10),
        testChanges:{removed:['tests/card.spec.ts'],disabled:['tests/cart.spec.ts']}}
      window.show=(verification)=>{
        const state=verification==='unable'?'done_not_verified':verification==='failed'?'working':'verified'
        const task={assignmentId:'task',conversationId:'worker',state,check:{outcome:verification,verification,staleReason:'candidate_changed',evidence}}
        root.render(<Context.Provider value={{workspaceId:'w',conversationId:'coord',overview:{tasks:[task]}}}>
          <div style={{padding:16}}><Bands conversationId="worker"/></div>
        </Context.Provider>)
      }
      window.show('passed')
      window.__ready=true`,
  })
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    browser, language: "ro", viewport: { width: 660, height: 510 }, initialCss: await motionRegressionCss(),
  })
  page.setDefaultTimeout(5000)
  for (const kind of ["command", "stale"]) {
    if (kind === "stale") await page.evaluate(() => (window as any).show("stale"))
    const line = page.locator('[data-testid="agent-evidence"][data-kind="' + kind + '"]')
    await line.waitFor()
    if (kind === "stale") assert.match(await line.innerText(), /s-a schimbat după verificare/)
    assert.match(await page.getByTestId("agent-evidence-test-warning").innerText(), /eliminate sau dezactivate/)
    await line.getByTestId("agent-evidence-open").click()
    const rows = page.getByTestId("agent-evidence-rows")
    for (const [name, value] of Object.entries({revision:"a123a123a123",base:"b678b678b678",removed:"tests/card.spec.ts",disabled:"tests/cart.spec.ts"})) {
      assert.equal(await rows.locator('[data-row="' + name + '"]').innerText(), value)
    }
    await page.keyboard.press("Escape")
    await rows.waitFor({state:"hidden"})
  }
  for (const outcome of ["unable", "failed"]) {
    await page.evaluate(outcome => (window as any).show(outcome), outcome)
    await page.locator('[data-band="' + (outcome === "failed" ? "sentBack" : "unverified") + '"]').waitFor()
    assert.equal(await page.getByTestId("agent-evidence").count(), 0)
    await page.getByTestId("agent-evidence-test-warning").getByRole("button").click()
    const rows = page.getByTestId("agent-evidence-rows")
    assert.equal(await rows.locator('[data-row="disabled"]').innerText(), "tests/cart.spec.ts")
    await page.keyboard.press("Escape")
    await rows.waitFor({state:"hidden"})
  }
  assert.deepEqual(errors, [])
})
