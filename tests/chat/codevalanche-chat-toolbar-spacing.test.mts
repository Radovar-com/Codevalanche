import assert from "node:assert/strict"
import { getEnvironment } from "../../lib/config/environment.ts"
import path from "node:path"
import test from "node:test"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

/**
 * Maintainer, 22 Dec 2026: the hover toolbar under an answer no longer offers "Check work", starts on the
 * answer's own edge, and leaves clear air above whatever follows (the "Worked for" line, an agent's
 * report, the next message) without moving a line. An agent's report is a card with room in it.
 * Set CHAT_SPACING_SHOTS to a folder to keep the pictures.
 */
test("the message toolbar has clear air under it in the Coordinator's chat, and nothing moves when it shows", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    stubsBySpec: {
      "mermaid": "exports.__esModule=true;exports.default={initialize(){},render(){throw Error('No diagrams')}};",
      "next/link": "const React=require('react');module.exports={__esModule:true,default:React.forwardRef((props,ref)=>React.createElement('a',{...props,ref}))};",
      "next/navigation": "exports.useRouter=()=>({push(){},refresh(){}});exports.usePathname=()=>'/studio';exports.useSearchParams=()=>new URLSearchParams();",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": `${CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB}\ntranslator.has = key => key in COPY;`,
    },
    entry: `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {ChatMessage} from '@/app/studio/_components/CodevalancheStudioChatTimeline';
      import {CodevalancheStudioTranscriptSurface as Surface} from '@/app/studio/_components/CodevalancheStudioChatMessageView';
      import {CodevalancheStudioDeferredChatTranscriptMount as Flow} from '@/app/studio/_components/CodevalancheStudioDeferredChatTranscriptMount';
      import {CodevalancheStudioCoordinatorContext as Context} from '@/app/studio/_components/codevalancheStudioCoordinatorContext';
      import {CodevalancheStudioCoordinatorWorkedLine as WorkedLine} from '@/app/studio/_components/CodevalancheStudioCoordinatorWorkedLine';
      import {CodevalancheStudioMidRunMessageFrame as Frame} from '@/app/studio/_components/CodevalancheStudioMidRunMessage';
      window.fetch = async () => new Response('{}', {status: 404});
      const props = { title: 'Demo', workspaceId: 'w', conversationId: 'c', createdAt: '2026-12-08T17:06:00Z',
        changedPaths: [], changedFiles: [], changedFileDiffs: [], changedFilesCollapsed: false, copied: false,
        onCopy() {}, onBranch() {} };
      const report = '**Where we are:** the eight changes in the branch exist and do what they say. The branch on GitHub is not the installed version, and the benchmark did not run on it. The two repairs that are missing are listed below, with the file and the test for each one, so that the next build can take them.';
      const worker = id => ({agentId:id,title:id,conversationId:'c-'+id,attempt:1,runId:'run_'+id,status:'reported',proof:null,previous:[]});
      const surface = { workspaceId: 'w', conversationId: 'c', overview: { ownerDecisions: {open: 0, items: []}, tasks: [], threads: [{conversationId: 'agent-1', title: 'Independent check'}],
        missionResult: { conclusion: {text: 'Done', at: 'x'}, counts: {verified:0,reported:2,stopped:0,waiting:0,working:0,failed:0},
          workers: [worker('a'), worker('b')], work: {startedAtMs: 0, endedAtMs: 14 * 60000} } } };
      createRoot(document.getElementById('root')).render(<Context.Provider value={surface}><div style={{height: '100vh', display: 'flex', background: 'var(--cv-bg, var(--ui-bg-canvas))'}}><Surface>
        <Flow conversationKey="c" transcriptSize={6} runActive={false} coordinator>{() => <>
          <ChatMessage {...props} id="first" role="assistant" visualProofRunId="run-1" body="I recommend option 1."/>
          <ChatMessage {...props} id="report" role="user" body={report} fromAgent={{conversationId: 'agent-1', title: 'Independent check 8 Dec: branch 1182, benchmark, what 1.1.82 still needs'}}/>
          <ChatMessage {...props} id="second" role="assistant" visualProofRunId="run-2" body="The check has finished after all."/>
          <Frame testId="framed" presentation={{phase: 'read', faded: false, line: '', action: null, canEdit: false}}><ChatMessage {...props} id="ask" role="user" body="Publish it."/></Frame>
          <div data-chat-row="line" data-testid="event">The agent finished</div>
          <ChatMessage {...props} id="last" role="assistant" visualProofRunId="run-3" body="Published."/>
        </>}</Flow>
        <WorkedLine running={false}/>
      </Surface></div></Context.Provider>);
      window.__ready = true;
    `,
  }, { viewport: { width: 700, height: 760 }, theme: "dark" })
  await page.getByTestId("coordinator-worked-line").waitFor()

  const measure = () => page.evaluate(() => {
    const rect = (node: Element) => node.getBoundingClientRect()
    const flow = document.querySelector(".cv-chat-flow")!
    const rows = [...flow.children, document.querySelector('[data-testid="coordinator-worked-line"]')!]
    return {
      tops: rows.map(row => Math.round(rect(row).top)),
      air: rows.slice(0, -1).flatMap((row, index) => {
        const bar = row.querySelector('[data-testid="studio-chat-message-actions"]')
        return bar ? [Math.round(rect(rows[index + 1]!).top - rect(bar).bottom)] : []
      }),
      edge: [...document.querySelectorAll('[data-testid="studio-chat-message-assistant"]')].map(message =>
        Math.round(rect(message.querySelector('[data-testid="studio-chat-message-actions"] svg')!).left - rect(message.querySelector(".cv-response-body")!).left)),
    }
  })
  const shots = getEnvironment().CHAT_SPACING_SHOTS
  const answer = (index: number) => page.getByTestId("studio-chat-message-assistant").nth(index)
  const shown = (index: number) => page.waitForFunction(at => getComputedStyle(document.querySelectorAll('[data-testid="studio-chat-message-assistant"]')[at]!
    .querySelector('[data-testid="studio-chat-message-actions"]')!).opacity === "1", index)
  const idle = await measure()
  for (const index of [0, 2]) {
    await answer(index).hover()
    await shown(index)
    if (shots) await page.screenshot({ path: path.join(shots, `answer-${index}.png`) })
    assert.deepEqual((await measure()).tops, idle.tops, "showing the toolbar moves nothing")
  }
  if (shots) t.diagnostic(JSON.stringify(idle))
  assert.equal(await page.getByRole("button", { name: "Check work" }).count(), 0)
  assert.deepEqual(idle.air, [12, 12, 16, 12], "clear air between a message's toolbar and the next row, whatever that row is")
  assert.deepEqual(idle.edge, [0, 0, 0], "the first action's icon stands on the answer's edge")

  const card = await page.getByTestId("from-agent-box").evaluate(node => {
    const style = getComputedStyle(node), rect = (item: Element) => item.getBoundingClientRect()
    return { padding: [style.paddingTop, style.paddingLeft], nameStartsBesideFrom: Math.round(node.querySelector('[data-testid="projects-agent-mention"]')!.getClientRects()[0]!.top - rect(node.querySelector('[data-slot="chat-card-title"]')!).top) < 11, headerToWords: Math.round(rect(node.querySelector('[data-slot="chat-card-body"]')!).top - rect(node.querySelector("header")!).bottom) }
  })
  assert.deepEqual(card, { padding: ["12px", "16px"], nameStartsBesideFrom: true, headerToWords: 8 })
  assert.deepEqual(errors, [])
})
