import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheStudioDecisions } from "../../app/studio/_components/codevalancheStudioDecisionsModel.ts"
import { buildCodevalancheStudioWorkerDock } from "../../app/studio/_components/codevalancheStudioCoordinatorWorkerDockModel.ts"
import { usageOfLimitPercent } from "../../app/studio/_components/project-settings/codevalancheStudioProjectSettingsWindowModel.ts"

// F09 (23 Dec 2026): an estimate, an old reading, an unnamed model and the work of checking each say what they are.

const view = { waiting: [], working: [], canClose: [], storeNotice: null }
const notice = (seq: number, kind: string, more: object = {}) => ({ seq, kind, atMs: seq * 100, ...more })
const dockOf = (...notices: object[]) => buildCodevalancheStudioWorkerDock({ ...view, notices } as never)

test("the newest budget line speaks, also when a new period starts after an old 100%", () => {
  const kinds = (...notices: object[]) => dockOf(...notices).alerts.map(alert => alert.kind)
  assert.deepEqual(kinds(notice(1, "budget.reached_80"), notice(2, "budget.reached_100")), ["budget100"])
  assert.deepEqual(kinds(notice(1, "budget.reached_100"), notice(2, "budget.reached_80")), ["budget80"])
  assert.deepEqual(kinds(), [])
})

test("a line about an earlier budget is not shown, also when nothing newer speaks", () => {
  const shown = (...ownerNotices: object[]) => buildCodevalancheStudioDecisions({ workspaceId: "w1", running: [], conversations: [], projections: new Map(), overview: { ownerNotices, storeNotice: null } } as never).notices.map(line => line.seq)
  assert.deepEqual(shown(notice(1, "budget.reached_100", { past: true })), [])
  assert.deepEqual(shown(notice(1, "budget.reached_100", { past: true }), notice(2, "budget.reached_80")), [2])
})

test("a limit's percent is never rounded to nothing or up to reached", () => {
  assert.deepEqual([0, 0.004, 0.29, 0.999, 1, 1.5].map(usageOfLimitPercent), ["0", "<1", "29", "99", "100", "150"])
})

const totals = { totalTokens: 100, inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0, inputNewTokens: 80, newTokens: 100, turns: 1 }
const model = (modelId: string | null) => ({ modelId, modelLabel: null, totalTokens: 100, regularInputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, threadCount: 1 })
const thread = (id: string, title: string, more: object = {}) => ({ ...totals, threadId: id, conversationId: `chat-${id}`, title, modelLabel: null, modelId: "small-1", modelIds: ["small-1"], coordinator: false, lastActivityAt: null, share: 0.3, ...more })
const usage = { ...totals, totalTokens: 300, newTokens: 300, runCount: 3, unreportedRunCount: 0, reported: true, cost: null, codeChanges: null, coordinatorShare: 0.4, verificationShare: 0.3,
  models: [model("small-1"), model(null)],
  threads: [thread("coordinator", "engine name", { coordinator: true }), thread("a", "Fix login"), thread("b", "Check login", { verifier: true })],
  budget: { kind: "tokens", limit: 1000, window: null, since: 1_700_000_000_000, used: 999, percent: 0.999, estimatedRuns: 2 },
  planPercent: { available: false, reason: "no_reading" },
  planReadings: [{ id: "codex/primary", connection: "codex", window: "primary", windowMinutes: 10080, usedPercent: 62, observedAt: "2026-01-01T00:00:00Z", resetsAt: "2026-01-02T00:00:00Z", stale: true }] }
const turns = { total: 2, used: totals, share: 0.4, projectNewTokens: 300, runCount: 2, reportedRunCount: 2, turns: [
  { why: "owner", updates: 0, atMs: 2, end: "failed", newTokens: 10 }, { why: "owner", updates: 0, atMs: 1, newTokens: 10 }] }

test("estimates, old readings, unnamed models, checking and the Coordinator's name on the screen", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioProjectsUsage as Usage} from '@/app/studio/_components/CodevalancheStudioProjectsUsage';
      import {CodevalancheStudioCoordinatorWorkerDock as Dock} from '@/app/studio/_components/CodevalancheStudioCoordinatorWorkerDock';
      window.fetch=async url=>Response.json({ok:true,view:String(url).includes('view=turns')?${JSON.stringify(turns)}:${JSON.stringify(usage)}});
      const none=()=>{};
      createRoot(document.getElementById('root')).render(<><Dock workspaceId="w1" dock={${JSON.stringify(dockOf(notice(1, "budget.reached_80", { estimatedRuns: 2 })))}} decisions={null} empty={null} hrefOf={none} onOpen={none}/>
        <Usage workspaceId="w1" enabled onAuthorizationFailure={none}/></>);window.__ready=true;
    `,
  }), { viewport: { width: 900, height: 1000 } })
  page.setDefaultTimeout(8_000)
  const screen = page.getByTestId("projects-usage")
  await screen.waitFor()
  assert.match(await page.getByTestId("worker-dock-alert").innerText(), /80% of its budget[\s\S]*Estimated: for 2 runs/)
  assert.match(await page.getByTestId("project-budget-used").innerText(), /\(99%\)/, "not reached yet")
  assert.match(await page.getByTestId("project-budget-estimated").innerText(), /Estimated: for 2 runs/)
  const plans = await page.getByTestId("projects-usage-plans").innerText()
  assert.match(plans, /62% used · [\s\S]*this limit has reset since · old reading[\s\S]*whole account's use/)
  assert.doesNotMatch(plans, /now/)
  const text = await screen.innerText()
  assert.match(text, /Verification\s*30%/)
  assert.match(text, /Model not reported/)
  assert.doesNotMatch(text, /engine name/)
  const rows = page.getByTestId("projects-usage-thread")
  assert.match(await rows.nth(0).innerText(), /^Coordinator/)
  assert.match(await rows.nth(2).innerText(), /Check login[\s\S]*Verification/)
  // The Coordinator's turns say how they ended when that is known, and nothing when it is not.
  await rows.nth(0).getByTestId("thread-usage").click()
  const dialog = page.getByTestId("thread-usage-dialog"), worked = page.getByTestId("thread-usage-turn")
  assert.match(await worked.nth(0).innerText(), /Failed/)
  assert.doesNotMatch(await worked.nth(1).innerText(), /Failed|Finished|Working/)
  assert.match(await dialog.innerText(), /^Coordinator/)
  assert.deepEqual(errors, [])
})
