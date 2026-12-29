import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// F03 (23 Dec 2026): a summary leads to the exact threads it was told about, not to those that work now.

test("a summary of five threads opens those five, with what had happened and how each stands now", async t => {
  const source = (n: number, event: string) => ({ agentId: `a${n}`, conversationId: `c${n}`, title: `Work ${n}`, event, atMs: Date.now() - 600_000 })
  const answerSources = [{ runId: "run_1", sources: [source(1, "finished"), source(2, "failed"), { ...source(3, "asked"), messageId: "desktop-run-assistant:run_3" }, source(4, "finished"), source(5, "finished")] },
    { runId: "run_2", sources: [{ agentId: null, conversationId: null, title: null, event: "unheard_of", atMs: Date.now() }] },
    { runId: "run_3", sources: [{ agentId: null, conversationId: "cwc_mine", title: "My chat", event: "watched", atMs: Date.now() }] }]
  const row = (n: number, state: string) => ({ key: `task:a${n}`, conversationId: `c${n}`, title: `Work ${n}`, section: "finished", state, after: [], steps: null, action: null, connection: "ok", decision: null })
  const rows = [row(1, "merged"), row(2, "working"), row(3, "verified"), row(4, "verified"), ...[6, 7, 8, 9, 10].map(n => row(n, "working"))]
  const command = { kind: "command", command: "npm test", covers: "The start works.", exitCode: 0 }
  const tasks = [
    { assignmentId: "a3", conversationId: "c3", title: "Work 3", check: { outcome: "passed", verification: "passed", evidence: command } },
    { assignmentId: "a4", conversationId: "c4", title: "Work 4", check: { outcome: "failed", verification: "failed", evidence: { ...command, command: "npm run linux", exitCode: 1 } } },
    { assignmentId: "a5", conversationId: "c5", title: "Work 5" },
    { assignmentId: "a9", conversationId: "c9", title: "Work 9", check: { outcome: "passed", verification: "passed", evidence: command } },
  ]
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/codevalancheStudioTeamContext": `exports.useCodevalancheStudioTeam=()=>({team:{rows:${JSON.stringify(rows)}}});` },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioCoordinatorContext as Context} from '@/app/studio/_components/codevalancheStudioCoordinatorContext';
      import {CodevalancheStudioAnswerSources as Sources} from '@/app/studio/_components/CodevalancheStudioAnswerSources';
      // "10 minutes ago" follows the language kept in the settings; without them it is the browser's.
      window.fetch=async()=>Response.json({ok:false,error:'settings_unavailable'},{status:503});window.__opened=[];
      const value={workspaceId:'w1',conversationId:'coord',overview:{tasks:${JSON.stringify(tasks)},answerSources:${JSON.stringify(answerSources)}},openThread:(id,ref)=>window.__opened.push([id,ref??null])};
      createRoot(document.getElementById('root')).render(<Context.Provider value={value}><button data-testid="outside" style={{position:"fixed",right:1,bottom:1,zIndex:999999}}>Outside</button>{['run_1','run_2','run_3','run_other'].map(id=><div key={id} data-testid={id}><Sources runId={id}/></div>)}</Context.Provider>);window.__ready=true;
    `,
  }), { viewport: { width: 600, height: 700 } })
  page.setDefaultTimeout(8_000)
  await page.clock.install()
  assert.equal(await page.getByTestId("answer-sources").count(), 3, "an answer nobody was told anything for has no button")
  const button = page.getByTestId("run_1").getByTestId("answer-sources")
  assert.equal(await button.innerText(), "5 threads")
  const popup = page.getByTestId("answer-sources-list")
  await button.hover()
  await popup.waitFor({ timeout: 1600 })
  await popup.hover()
  await page.clock.runFor(230)
  assert.ok(await popup.isVisible())
  await button.click()
  await page.mouse.move(580, 675)
  await page.clock.runFor(240)
  assert.ok(await popup.isVisible(), "click pins a hovered list")
  await page.keyboard.press("Escape")
  await popup.waitFor({ state: "hidden" })
  await page.keyboard.press("Tab")
  await button.focus()
  await popup.waitFor({ timeout: 1600 })
  await button.press("ArrowDown")
  await page.waitForFunction(()=>document.activeElement?.closest('[data-testid="answer-sources-list"]'))
  await page.keyboard.press("Escape")
  await popup.waitFor({ state: "hidden" })
  assert.equal(await button.evaluate(el => el === document.activeElement), true)
  await button.click()
  await page.getByTestId("outside").click()
  await popup.waitFor({ state:"hidden" })
  await button.click()
  const list = page.getByTestId("answer-sources-list").locator("li")
  const words = await list.allInnerTexts()
  assert.deepEqual(words.map((text: string) => text.slice(0, 6)), ["Work 1", "Work 2", "Work 3", "Work 4", "Work 5"])
  assert.match(words[0]!, /Its agent finished[\s\S]*Now: Verified and merged/)
  assert.match(words[1]!, /Its agent failed[\s\S]*Now: In progress/)
  assert.match(words[4]!, /Not in the project any more/)
  await list.nth(2).getByRole("button").press("Enter")
  assert.deepEqual(await page.evaluate(() => (window as any).__opened), [["c3", "message:desktop-run-assistant:run_3"]], "the answer it was told about")
  await page.getByTestId("answer-sources-list").waitFor({ state: "hidden" })
  // Which message is not known (older data): the thread itself.
  await button.click()
  await list.first().getByRole("button").press("Enter")
  assert.deepEqual(await page.evaluate(() => (window as any).__opened.at(-1)), ["c1", null])
  // A conversation the owner asked to watch is no agent's: it opens, and is not said to have left the project.
  await page.getByTestId("run_3").getByTestId("answer-sources").click()
  assert.doesNotMatch(await list.first().innerText(), /Not in the project any more/)
  await list.first().getByRole("button").press("Enter")
  assert.deepEqual(await page.evaluate(() => (window as any).__opened.at(-1)), ["cwc_mine", null])
  // An update without an agent and with a kind this screen does not know: said plainly, nothing to open.
  assert.equal(await page.getByTestId("run_2").getByTestId("answer-sources").innerText(), "What this answer started from", "the project is not a thread")
  await page.getByTestId("run_2").getByTestId("answer-sources").click()
  assert.match(await list.first().innerText(), /^The project/)
  assert.equal(await list.first().getByRole("button").count(), 0)
  await page.keyboard.press("Escape")
  // The proof: of the threads this answer is about only, each with its own verdict; none for work nobody checked.
  assert.equal(await page.getByTestId("answer-proof").count(), 1)
  await page.getByTestId("run_1").getByTestId("answer-proof").click()
  const proofs = await page.getByTestId("answer-proof-list").locator("li").allInnerTexts()
  assert.equal(proofs.length, 2)
  assert.match(proofs[0]!, /^Work 3[\s\S]*Verified[\s\S]*npm test/)
  assert.match(proofs[1]!, /^Work 4[\s\S]*npm run linux/)
  assert.doesNotMatch(proofs[1]!, /Verified/)
  assert.deepEqual(errors, [])
})
