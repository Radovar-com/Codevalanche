/**
 * Mandate 5 Dec 2026, §5b.2 (T13): the card of changed files shows its folder
 * tree on the LAST turn only; an earlier turn folds it to one line by itself,
 * and the person's click still flips either. One card per run: the live
 * timeline draws no second one once the run's answer carries it. The real
 * transcript rows are mounted; the message is a stand-in that shows what it
 * was handed.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { isCodevalancheRunChangesCardInTranscript } from "../../app/studio/_components/transcript/codevalancheTranscriptChangedFilesPlacement.ts"

test("an earlier turn's changed files fold to one line, the last turn's stay open, a click flips either", async (t) => {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioChatTimeline": "const React=require('react');exports.ChatMessage=(p)=>React.createElement('div',{'data-testid':'msg','data-id':p.id,'data-folded':String(p.changedFilesCollapsed)});",
    },
    entry: `import React from 'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';
    import{CodevalancheStudioTranscriptTurnRows as Rows}from'@/app/studio/_components/transcript/CodevalancheStudioTranscriptTurnRows';
    const root=createRoot(document.getElementById('root'));
    const entry=(id,kind,runId)=>({id,kind,title:'',body:id,relatedId:runId,changedPaths:kind==='agent'?['a.ts','b.ts']:[],changedFiles:[],changedFileDiffs:[],createdAt:'2026-12-05T08:00:00.000Z'});
    const turn=(id,role,runId)=>({id,role,body:id,runId,serverEntry:entry(id,role==='user'?'user':'agent',runId)});
    window.__render=(collapsed={})=>{
      const turns=[turn('u1','user','r1'),turn('a1','assistant','r1'),turn('u2','user','r2'),turn('a2','assistant','r2')];
      const input={conversationId:'c1',selectedWorkspace:{id:'w1'},collapsedChangedFilesByMessageId:collapsed,agentLoopHistory:[],desktopAgentRunHistory:[],pendingPromptAttachments:[]};
      flushSync(()=>root.render(<Rows turns={turns} input={input} conversationKey="c1" chatTranscriptSurfaceId="s" handleQuoteSelection={()=>{}} openAttachmentPreview={()=>{}}
        studioTranslator={{t:(k)=>k,formattingLocale:'en'}} transcriptOriginLabelByEntryId={new Map()} transcriptOriginPresentation={{dividers:new Map()}}/>));};
    window.__render();window.__ready=true;`,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle)
  const folded = () => page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-testid=msg]")]
    .filter((node) => node.getAttribute("data-id")!.startsWith("a")).map((node) => [node.getAttribute("data-id"), node.getAttribute("data-folded")])))
  assert.deepEqual(await folded(), { a1: "true", a2: "false" }, "the earlier turn folds, the last stays open")
  // The person opens the earlier one and folds the last one.
  await page.evaluate(() => (window as unknown as { __render: (c: object) => void }).__render({ a1: true, a2: true }))
  assert.deepEqual(await folded(), { a1: "false", a2: "true" })
  assert.deepEqual(errors, [])
})

test("the live timeline draws no second changes card once the run's answer carries one", () => {
  const turns = [
    { role: "user", serverEntry: { relatedId: "r1", changedPaths: [] } },
    { role: "assistant", serverEntry: { relatedId: "r1", changedPaths: ["a.ts"] } },
    { role: "assistant", serverEntry: { relatedId: "r2", changedPaths: [] } },
  ]
  assert.equal(isCodevalancheRunChangesCardInTranscript(turns, "r1"), true)
  assert.equal(isCodevalancheRunChangesCardInTranscript(turns, "r2"), false, "no files in the answer yet: the timeline keeps its row")
  assert.equal(isCodevalancheRunChangesCardInTranscript(turns, null), false)
})
