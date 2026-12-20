import assert from "node:assert/strict"
import test from "node:test"

import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { readCodevalancheMissionsEvent } from "../../app/studio/_components/codevalancheStudioPeerMessagePresentation.ts"

// n10 D1 rows in the Coordinator's chat (C-D1 API, "lines, not cards"): `missions.checkDecide` (the app cannot check
// this agent again by itself, the Coordinator decides) and `missions.agentUnverified` (finished, not verified for
// 10 minutes) are event lines in the reader's language with the agent as a pill, never a raw marker, never a card.

const ID = "agent-coordination:missions:0123456789abcdef0123456789abcdef"
const row = (body: string) => `From Invoice totals (cwc_inv), run none:\n\n${body}`

test("n10_u2_check_rows_01 the two D1 rows are events", () => {
  assert.deepEqual(readCodevalancheMissionsEvent(ID, row(`[codevalanche:missions.checkDecide] {"reason":"target_moved_3"}`)),
    { key: "checkDecide", agentConversationId: "cwc_inv", agentTitle: "Invoice totals" })
  assert.deepEqual(readCodevalancheMissionsEvent(ID, row(`[codevalanche:missions.agentUnverified] {"turn":3}`)),
    { key: "agentUnverified", agentConversationId: "cwc_inv", agentTitle: "Invoice totals" })
  assert.equal(readCodevalancheMissionsEvent(ID, row(`[codevalanche:missions.agentUnverified] not json`)), null)
})

test("n10_u2_check_rows_02 they read as sentences with the agent's pill", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    stubsBySpec: { "next/link": `const React=require('react');module.exports=props=>React.createElement('a', {...props,prefetch:undefined},props.children);` },
    stubsByModule: {
      "lib/localization/codevalancheLocalizationRuntime": `exports.useCodevalancheTextDirection=()=>"ltr";`,
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioProjectsAgentMention": `const React=require('react');exports.CodevalancheStudioProjectsAgentMention=p=>React.createElement('a',{'data-testid':'pill'},p.children);`,
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioCoordinatorEventRow as Row} from '@/app/studio/_components/CodevalancheStudioCoordinatorEventRow';
      import {readCodevalancheMissionsEvent as read} from '@/app/studio/_components/codevalancheStudioPeerMessagePresentation';
      const id='${ID}', at='2026-11-15T09:12:00Z';
      const rows=[['decide','[codevalanche:missions.checkDecide] {}'],['unverified','[codevalanche:missions.agentUnverified] {"turn":3}']];
      createRoot(document.getElementById('root')).render(<div style={{width:640,padding:16}}>
        {rows.map(([k,b])=><div key={k} data-case={k}><Row event={read(id,'From Invoice totals (cwc_inv), run none:\\n\\n'+b)} createdAt={at}/></div>)}
      </div>);window.__ready=true;`,
  }, { theme: "light", direction: "ltr", language: "en" })
  const decide = page.locator('[data-case="decide"]'), unverified = page.locator('[data-case="unverified"]')
  await decide.getByTestId("coordinator-event").waitFor()
  assert.equal(await decide.getByTestId("pill").innerText(), "Invoice totals")
  assert.match(await decide.innerText(), /cannot check .*Invoice totals.* again by itself; the Coordinator decides/i)
  assert.match(await unverified.innerText(), /Invoice totals.* finished and has not been verified for 10 minutes/i)
  assert.doesNotMatch(await page.locator("body").innerText(), /codevalanche:|missions\.|\{|turn/)
  assert.equal(await page.locator("button").count(), 0, "a line, not a card")
  assert.deepEqual(errors, [])
})
