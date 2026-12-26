// N29: the conversation of an agent that never started says why it did not, both beside the Coordinator and in a window of
// its own. Any other empty conversation keeps its invitation.
import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const REASON = "Git could not make this agent's copy"

test("an agent that did not start says why in its own empty conversation", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/dynamic": "exports.__esModule=true;exports.default=()=>()=>null;",
      "next/link": "const React=require('react');exports.__esModule=true;exports.default=props=>React.createElement('a',props);",
      "next/navigation": "exports.useRouter=()=>({push(){},refresh(){}});exports.usePathname=()=>'/studio';exports.useSearchParams=()=>new URLSearchParams();" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": `${CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB}
        const fullTranslator={locale:'en',formattingLocale:'en-US',pseudo:false,t:translate,has:key=>COPY[key]!==undefined};
        exports.useCodevalancheStudioLocalization=()=>({translator:fullTranslator,t:translate});`,
      "app/studio/_components/useCodevalancheStudioProjectsAttention": "exports.useCodevalancheStudioProjectsAttention=()=>({});",
      "app/studio/_components/useCodevalancheStudioProjectsViews": "exports.useCodevalancheStudioProjectsViews=()=>({snapshot:{phase:'ready',overview:window.__overview},refresh(){}});",
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioChatTranscriptView as View} from '@/app/studio/_components/CodevalancheStudioChatTranscriptView';
      import {CodevalancheStudioCoordinatorContext as Context} from '@/app/studio/_components/codevalancheStudioCoordinatorContext';
      import {CodevalancheStudioAgentWindowCoordinatorProvider as Window} from '@/app/studio/_components/CodevalancheStudioAgentWindowCoordinator';
      import {TooltipProvider} from '@/components/ui/tooltip';
      window.fetch=async()=>Response.json({ok:false},{status:404});
      const task=(id,nativeError)=>({assignmentId:id,conversationId:id,title:id,state:nativeError?'failed':'working',nativeError,attentionItems:[]});
      window.__overview={tasks:[task('failed',{outcome:'failed',reason:${JSON.stringify(REASON)}}),task('starting',null)],threads:[]};
      const noop=()=>{},presentation={labels:new Map(),dividers:new Map()},workspace={id:'w1',rootDir:'C:/lab'};
      const Thread=({id})=>{const input={selectedWorkspace:workspace,conversationId:id,conversation:{id,workspaceId:'w1',entries:[]},localEntries:[],agentLoopHistory:[],desktopAgentRunHistory:[],
          pendingPromptAttachments:[],queuedPrompts:[],collapsedChangedFilesByMessageId:{},aiReviewDecisions:{},aiReviewComments:{},chatScrollRef:{current:null},isRunningAgent:false,
          showInitialBrief:false,pendingPrompt:null,latestRun:null,activityLedger:null,desktopAgentProjection:null,runningStatusLabel:'',showScrollToBottom:false,onScroll:noop,onWheel:noop,onScrollToBottom:noop};
        return <View {...{input,chatTranscriptSurfaceId:'chat-'+id,conversationEntries:[],collapsedConversationTurns:[],renderedConversationTurns:[],visibleConversationTurns:[],visibleLocalEntries:[],
          deferredTranscriptSize:0,followUpNotice:null,handleQuoteSelection:noop,hasVisibleThreadContent:false,isNewConversationDraft:false,latestRunAlreadyInConversation:false,openAttachmentPreview:noop,
          pendingPromptAlreadyInConversation:false,selectedChatModelDriverId:'codex',shouldRenderResponseTimeline:false,shouldShowActivityLedgerInThread:false,
          studioTranslator:{t:key=>key,has:()=>false,formattingLocale:'en-US'},terminalVerdictAlreadyInTranscript:false,transcriptOriginLabelByEntryId:presentation.labels,
          transcriptOriginPresentation:presentation,transcriptWindow:{window:{hiddenTurns:0,visibleTurns:0,start:0},showEarlier:noop,showAll:noop}}}/>};
      const Case=({name,children})=><section data-case={name} style={{height:220,display:'flex',flexDirection:'column'}}>{children}</section>;
      createRoot(document.getElementById('root')).render(<TooltipProvider>
        <Case name="beside"><Context.Provider value={{workspaceId:'w1',conversationId:'coord',refresh:noop,openThread:noop,overview:window.__overview}}><Thread id="failed"/></Context.Provider></Case>
        <Case name="own-window"><Window workspaceId="w1" coordinatorConversationId="coord"><Thread id="failed"/></Window></Case>
        <Case name="starting"><Window workspaceId="w1" coordinatorConversationId="coord"><Thread id="starting"/></Window></Case>
        <Case name="plain"><Thread id="failed"/></Case></TooltipProvider>);window.__ready=true;`,
  }, { viewport: { width: 760, height: 900 }, theme: "light", direction: "ltr", language: "en" })
  const words = (name: string) => page.locator(`[data-case="${name}"]`).innerText()
  await page.locator('[data-case="plain"]').getByText("Start with a brief").waitFor()
  for (const name of ["beside", "own-window"]) {
    assert.ok((await words(name)).includes(REASON), `${name}: ${await words(name)}`)
    assert.doesNotMatch(await words(name), /Start with a brief/u)
  }
  assert.match(await words("starting"), /Start with a brief/u)
  assert.deepEqual(errors, [])
})
