import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// F09 (23 Dec 2026): use by request and period, what was not reported, and each time an agent worked.

const totals = (total: number | null, input: number | null, fresh: number | null) => ({ totalTokens: total, inputTokens: null, outputTokens: 200, cacheReadTokens: 700, cacheWriteTokens: 100, cacheHitRate: 0.7, inputNewTokens: input, newTokens: fresh, turns: 1 })
const thread = (id: string, title: string, share: number, more: object = {}) => ({ ...totals(1200, 200, 500), threadId: id, conversationId: `chat-${id}`, title, modelLabel: null, modelId: "small-1", modelIds: ["small-1"], coordinator: false, lastActivityAt: null, share, ...more })
const all = { ...totals(2700, null, 2000), runCount: 10, unreportedRunCount: 2, reported: true, cost: null, models: [], coordinatorShare: 0, codeChanges: null, runningTurns: 0, runningTurnCounted: true,
  wholeCountedTurns: 1, unlisted: totals(40, 40, 40), shared: null,
  threads: [thread("coordinator", "Coordinator", 0.005, { coordinator: true }), thread("a", "Fix login", 0.25, { modelIds: ["small-1", "big-2"] }), thread("b", "Write tests", 0.75, { totalTokens: 900 })],
  planReadings: [{ id: "codex/primary", connection: "codex", window: "primary", windowMinutes: 10080, usedPercent: 62, observedAt: "2026-01-01T00:00:00Z", resetsAt: "2099-01-05T10:00:00Z", stale: true }] }
const request = { ...all, ...totals(1200, 200, 500), runCount: 1, unreportedRunCount: 0, unlisted: null, wholeCountedTurns: 0, planReadings: [], shared: totals(10, 10, 10), threads: [thread("a", "Fix login", 1)] }
const turns = { total: 40, used: totals(1200, 200, 500), share: 0.25, projectNewTokens: 2000, runCount: 4, reportedRunCount: 3, turns: [
  { why: "message", atMs: 4, endedAtMs: null, end: null, files: null, same: false, newTokens: null },
  { why: "limit_back", atMs: 3, endedAtMs: 4, end: "finished", files: 0, same: true, newTokens: 300 },
  { why: "first", atMs: 2, endedAtMs: 3, end: "finished", files: 2, same: false, newTokens: 200 },
  { why: "code_nobody_named", atMs: 1, endedAtMs: 2, end: "failed", files: null, same: false, newTokens: 0 }] }

test("the project's use by request, its basis, and each time an agent worked", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioProjectsUsage as Usage} from '@/app/studio/_components/CodevalancheStudioProjectsUsage';
      import {CodevalancheStudioThreadUsage as Line} from '@/app/studio/_components/CodevalancheStudioThreadUsage';
      window.__urls=[];
      window.fetch=async url=>{url=String(url);window.__urls.push(url);
        return Response.json({ok:true,view:url.includes('view=turns')?${JSON.stringify(turns)}:url.includes('scope=request')?{...${JSON.stringify(request)},requestKnown:!window.__unknown}:${JSON.stringify(all)}})};
      const none=()=>{};
      function App(){const [line,setLine]=React.useState('1');window.__line=setLine;return <><div data-row="line"><Line workspaceId="w1" assignmentId="a" title="Fix login" line={line}/></div><Usage workspaceId="w1" enabled onAuthorizationFailure={none}/></>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
    `,
  }), { viewport: { width: 900, height: 1000 } })
  page.setDefaultTimeout(8_000)
  const basis = page.getByTestId("projects-usage-basis")
  await basis.waitFor()
  assert.match(await basis.innerText(), /8 of 10 runs reported their use[\s\S]*deleted since: 40 new[\s\S]*Estimated: for 1 runs[\s\S]*Cost unavailable/)
  const screen = await page.getByTestId("projects-usage").innerText()
  assert.match(screen, /Total, re-reads included\s*2\.7K/)
  assert.match(screen, /New input\s*Unknown/, "missing data is not a number")
  assert.match(screen, /part of the 2K new tokens shown here/)
  assert.match(await page.getByTestId("projects-usage-plans").innerText(), /62%[\s\S]*resets [\s\S]*old reading, refresh it in Your AIs/)
  const rows = page.getByTestId("projects-usage-thread")
  assert.match(await rows.nth(0).innerText(), /Write tests/, "ordered by the share it says, not by the total")
  assert.match(await rows.nth(1).innerText(), /Small 1, Big 2/i)
  assert.match(await rows.nth(2).innerText(), /<1%/)

  // The filter keeps its place and focus while the numbers change.
  await page.getByTestId("projects-usage-scope").click()
  await page.getByRole("option", { name: "Current request" }).click()
  await basis.getByText(/Shared coordination, for several requests at once: 10 new tokens/).waitFor()
  assert.equal(await rows.count(), 1)
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "projects-usage-scope")
  await page.getByTestId("projects-usage-scope").click()
  await page.getByRole("option", { name: "Last 7 days" }).click()
  await page.waitForFunction(() => (window as any).__urls.some((url: string) => /since=\d{12,}/.test(url)))

  // A project from before requests were recorded: said, not shown as zero use.
  await page.evaluate(() => { (window as any).__unknown = true })
  await page.getByTestId("projects-usage-scope").click()
  await page.getByRole("option", { name: "Current request" }).click()
  await basis.getByText("No request of yours is recorded in this project yet.").waitFor()

  // In a thread: one short line, and the detail when asked.
  const line = page.locator('[data-row="line"]').getByTestId("thread-usage")
  assert.equal(await line.innerText(), "500 new tokens")
  await line.click()
  const dialog = page.getByTestId("thread-usage-dialog"), worked = page.getByTestId("thread-usage-turn")
  assert.match(await worked.nth(0).innerText(), /A message arrived for it[\s\S]*Working now[\s\S]*Unknown/)
  assert.match(await worked.nth(1).innerText(), /The AI's limit reset[\s\S]*Same answer as the time before, no files changed[\s\S]*300/)
  assert.match(await worked.nth(2).innerText(), /files changed: 2/)
  assert.doesNotMatch(await dialog.innerText(), /code_nobody_named/)
  assert.match(await dialog.innerText(), /3 of 4 runs reported[\s\S]*The latest 4 of 40/)
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })
  const reads = () => page.evaluate(() => (window as any).__urls.filter((url: string) => url.includes("view=turns")).length)
  const before = await reads()
  await page.evaluate(() => (window as any).__line("2"))
  await page.waitForFunction(count => (window as any).__urls.filter((url: string) => url.includes("view=turns")).length === count + 1, before)
  assert.deepEqual(errors, [])
})
