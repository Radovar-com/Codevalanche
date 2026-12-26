import assert from "node:assert/strict"
import test from "node:test"
import { codevalancheStudioEvidence } from "../../app/studio/_components/codevalancheStudioEvidenceModel.ts"
import { codevalancheStudioMergeCard } from "../../app/studio/_components/codevalancheStudioMergeCardModel.ts"
import { buildCodevalancheStudioTeam } from "../../app/studio/_components/codevalancheStudioTeamModel.ts"
import { describeCodevalancheStudioTeamRow } from "../../app/studio/_components/codevalancheStudioTeamText.ts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// P27: a check that passed and left tests out says so beside "Verified", not only in Details.
const checkOf = (skipped: number, more: object = {}) => ({ outcome: "passed", verification: "passed", note: null, round: 1, tests: 1, evidence: { kind: "command", command: "node --test", exitCode: 0, tests: { passed: 4, failed: 0, skipped } }, ...more })
const taskOf = (check: object, more: object = {}) => ({ assignmentId: "a", conversationId: "worker", title: "Login", state: "verified", updatedAt: "2026-12-22T10:00:00Z", ownerStatus: { group: "can_close" }, check, ...more })
const row = (task: object) => describeCodevalancheStudioTeamRow(buildCodevalancheStudioTeam({ workspaceId: "w1", overview: { tasks: [task], coordinatorConversationId: "coord" },
  view: { waiting: [], waitingConversationIds: [] }, running: [], coordinatorTitle: "C" } as never).rows[0]!, ((key: string, values?: { skipped?: string }) => `${key.split(".").pop()}${values?.skipped ? `=${values.skipped}` : ""}`) as never, () => "")

test("the team's row and the merge card count the tests a passed check left out", () => {
  assert.equal(row(taskOf(checkOf(1))), "verified · tests=1")
  assert.equal(row(taskOf(checkOf(0))), "verified")
  const ready = (check: object) => codevalancheStudioMergeCard(taskOf(check, { merge: { state: "ready", target: "main", files: ["a.ts"] } }) as never)!.lines.map(line => line.key.split(".").pop())
  assert.deepEqual(ready(checkOf(2)), ["verified", "tests"])
  assert.deepEqual(ready(checkOf(0)), ["verified"])
  assert.equal(codevalancheStudioEvidence(checkOf(1, { verification: "stale", staleReason: "file_changed" }) as never, key => key)!.skippedTests, undefined, "a pass that no longer counts is not counted")
})

test("the agent's thread says it on the Verified line", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "next/link": "module.exports=()=>null" },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `import React from 'react';import{createRoot}from'react-dom/client';
      import{CodevalancheStudioCoordinatorContext as Context}from'@/app/studio/_components/codevalancheStudioCoordinatorContext';
      import{CodevalancheStudioAgentBands as Bands}from'@/app/studio/_components/CodevalancheStudioAgentBands';
      const root=createRoot(document.getElementById('root'));
      window.show=task=>root.render(<Context.Provider value={{workspaceId:'w',conversationId:'coord',overview:{tasks:[task]}}}><Bands conversationId="worker"/></Context.Provider>);window.__ready=true;` }))
  page.setDefaultTimeout(5_000)
  const line = page.getByTestId("agent-evidence")
  await page.evaluate(task => (window as any).show(task), taskOf(checkOf(1)))
  await line.waitFor()
  assert.match(await line.innerText(), /exited with 0 · 4 passed, 0 failed, 1 skipped/u)
  await page.evaluate(task => (window as any).show(task), taskOf(checkOf(0)))
  await page.getByTestId("agent-evidence-skipped").waitFor({ state: "detached" })
  assert.doesNotMatch(await line.innerText(), /skipped/u)
  assert.deepEqual(errors, [])
})
