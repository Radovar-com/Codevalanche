import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("a completed /compact with no answer keeps the journal divider under its own prompt", async t => {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime": 'exports.useCodevalancheTextDirection=()=>"ltr";',
      "app/studio/_components/CodevalancheStudioChatTimeline": 'exports.ChatMessage=props=>props.body || "empty activity";',
      "app/studio/_components/codevalancheAgentRunStepsStore": [
        "exports.loadCodevalancheAgentRunSteps=async()=>{};",
        "exports.useCodevalancheAgentRunSteps=runId=>{window.reads.push(runId);",
        "const note={id:'n',kind:'compaction',text:'manual',beforeStepId:null};",
        "return {snapshot:{steps:[],settled:true,narration:runId==='not-proven'?[]:[note]}}};",
      ].join(""),
    },
    entry: `
      import React from 'react'
      import {createRoot} from 'react-dom/client'
      import {CodevalancheStudioTranscriptTurnRows as Rows} from '@/app/studio/_components/transcript/CodevalancheStudioTranscriptTurnRows'
      window.reads=[]
      const history=[]
      const row=(runId,body='/compact',role='user',status='finished')=>{
        const id='message:desktop-run-'+role+':'+runId
        history.push({runId,status,workspaceId:'w',conversationId:'c'})
        if (!body) return {id,runId,role,body,localEntry:{id,runId,role,body,status:'complete',createdAt:'2026-12-29T10:00:00.000Z'}}
        return {id,runId,role,body,serverEntry:{id,kind:role==='user'?'user':'agent',title:'',body,relatedId:runId,
          createdAt:'2026-12-29T10:00:00.000Z',attachments:[],changedPaths:[],changedFiles:[],changedFileDiffs:[]}}
      }
      const turns=[row('ordinary','First'),row('manual'),row('manual','','assistant'),row('next','Next'),row('failed','/compact','user','failed'),
        row('not-proven'),row('answered'),row('answered','Already shown','assistant')]
      const input={conversationId:'c',selectedWorkspace:{id:'w'},collapsedChangedFilesByMessageId:{},
        desktopAgentRunHistory:history,agentLoopHistory:[],pendingPromptAttachments:[],aiReviewComments:{}}
      createRoot(document.getElementById('root')).render(<Rows turns={turns} input={input} conversationKey="c"
        chatTranscriptSurfaceId="s" handleQuoteSelection={()=>{}} openAttachmentPreview={()=>{}}
        studioTranslator={{t:k=>k,locale:'en',formattingLocale:'en'}} transcriptOriginLabelByEntryId={new Map()}
        transcriptOriginPresentation={{dividers:new Map()}}/>)
      window.__ready=true
    `,
  })
  const { page } = await openCodevalancheChromiumBundle(t, bundle, { language: "en", theme: "dark" })
  await page.waitForFunction(() => document.body.textContent?.includes("Already shown"))
  const line = page.getByTestId("codevalanche-agent-run-compaction-marker")
  assert.equal(await line.count(), 1)
  assert.equal(await line.innerText(), "Context compacted on request")
  assert.doesNotMatch(await page.locator("#root").innerText(), /empty activity/u)
  assert.match((await page.locator("#root").innerText()).replace(/\s+/gu, ""), /First\/compactContextcompactedonrequestNext/u)
  assert.deepEqual(await page.evaluate(() => Array.from(new Set((window as any).reads)).sort()), ["manual", "not-proven"])
})
