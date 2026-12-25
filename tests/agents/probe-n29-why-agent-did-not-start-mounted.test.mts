// N29: the owner sees why an agent did not start: in the line in the Coordinator's chat and in the thread's Details. The
// engine sends it as `nativeError.reason`. Control: the failure itself and its Try again are drawn.
import assert from "node:assert/strict"
import test from "node:test"
import { describeCodevalancheStudioAgentFailure } from "../../app/studio/_components/codevalancheStudioFailureMessage.ts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("a cause is said in words, never as a code", () => {
  const say = (reason: string | null) => describeCodevalancheStudioAgentFailure(reason)
  assert.equal(say(null), null)
  assert.match(say("claude_cli_not_signed_in")!, /Claude isn't signed in/)
  assert.equal(say("some_unknown_code"), "Codevalanche could not complete this action. Try again; if it still fails, reopen the app.")
  assert.equal(say("run_refused: the model is not available (model_missing)"), "the model is not available")
  assert.equal(say("Its own copy of the project could not be made: the disk is full"), "Codevalanche couldn't get this task's folder ready. Reason: the disk is full")
})

const REASON = "Git could not make this agent's copy"

test("probe_n29: the reason an agent did not start is on its line and in its Details", async t => {
  const task = { assignmentId: "a1", assignmentRevision: 1, conversationId: "cwc_menu", title: "Menu page", activeAssignment: true, stale: false, state: "failed", started: null, updatedAt: null,
    nativeError: { outcome: "failed", reason: REASON }, attentionItems: [], after: [] }
  const row = { key: "task:a1", conversationId: "cwc_menu", title: "Menu page", section: "attention", state: "failed", after: [], steps: null, action: null, connection: "ok", decision: null }
  const { page } = await mountMotionRegression(t, {
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/link": "const React=require('react');module.exports=p=>React.createElement('a',{href:'#'},p.children);", "next/navigation": "exports.useRouter=()=>({push(){},refresh(){}});" },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/codevalancheStudioTeamContext": `exports.useCodevalancheStudioTeam=()=>({team:{rows:[${JSON.stringify(row)}]}});` },
    entry: `import React from 'react';import{createRoot}from'react-dom/client';
      import{CodevalancheStudioCoordinatorContext as Context}from'@/app/studio/_components/codevalancheStudioCoordinatorContext';
      import{CodevalancheStudioCoordinatorEventRow as Row}from'@/app/studio/_components/CodevalancheStudioCoordinatorEventRow';
      import{readCodevalancheMissionsEvent as read}from'@/app/studio/_components/codevalancheStudioPeerMessagePresentation';
      import{CodevalancheStudioTeamThreadDetails as Details}from'@/app/studio/_components/CodevalancheStudioTeamThreadDetails';
      window.fetch=async()=>Response.json({ok:false},{status:503});
      const task=${JSON.stringify(task)};
      const event=read('agent-coordination:missions:0123456789abcdef0123456789abcdef','From Menu page (cwc_menu), run none:\\n\\n[codevalanche:missions.agentFailed]');
      createRoot(document.getElementById('root')).render(<Context.Provider value={{workspaceId:'w1',conversationId:'coord',refresh(){},openThread(){},overview:{tasks:[task],threads:[]}}}>
        <section data-case="line"><Row event={event} createdAt="2026-12-23T10:00:00.000Z"/></section><section data-case="thread"><Details conversationId="cwc_menu" task={task}/></section></Context.Provider>);window.__ready=true;`,
  }, { viewport: { width: 760, height: 700 }, theme: "light", direction: "ltr", language: "en" })
  const line = page.locator('[data-case="line"]')
  await line.getByTestId("coordinator-event-retry").waitFor()
  await page.locator('[data-case="thread"]').getByRole("button").last().click()
  const details = page.getByTestId("project-thread-details")
  await details.waitFor()
  const seen = { line: (await line.innerText()).includes(REASON), details: (await details.innerText()).includes(REASON) }
  assert.deepEqual(seen, { line: true, details: true }, "where the owner reads the reason")
})
