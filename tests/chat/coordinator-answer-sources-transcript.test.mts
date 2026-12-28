import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

/**
 * The sources above, the proof and "Compare variants" under the Coordinator's answer, through the real transcript and only with
 * what the desktop app delivers. A chat read again: the entries the engine's own conversation store answered with
 * (`a_saved_answer_is_read_back_with_the_run_that_wrote_it` keeps the fixture equal to them). A turn on screen: the entries
 * the send itself builds. There is no loop history: a desktop run is never in it.
 */
const SAVED = readFileSync(new URL("../fixtures/coordinator-answer-entries.json", import.meta.url), "utf8")
const ENTRY = `
  import React from 'react'
  import { createRoot } from 'react-dom/client'
  import { flushSync } from 'react-dom'
  import { TooltipProvider } from '@/components/ui/tooltip'
  import { CodevalancheStudioArtifactsProvider } from '@/app/studio/_components/CodevalancheStudioArtifactsContext'
  import { CodevalancheStudioChatTranscriptView } from '@/app/studio/_components/CodevalancheStudioChatTranscriptView'
  import { CodevalancheStudioCoordinatorContext } from '@/app/studio/_components/codevalancheStudioCoordinatorContext'
  import { isVisibleChatConversationEntry } from '@/app/studio/_components/codevalancheStudioChatPanelModel'
  import { projectCodevalancheStudioConversationReadModel } from '@/app/studio/_components/containers/codevalancheStudioConversationProjection'
  import { bindAgentChatLifecycleAssistantRun, buildAgentChatLifecycleCompletedEntries, buildAgentChatLifecycleEntryIds, buildAgentChatLifecycleInitialEntries } from '@/app/studio/_components/containers/agentChatRunLifecycleEntries'
  import { resolveCodevalancheTranscriptWindow, splitCodevalancheTranscriptTurns } from '@/app/studio/_components/transcript/visibleWindow.ts'
  const at = '2026-11-28T10:00:00.000Z'
  const made = conversationId => ({ path:'screen.png', conversationId, agent:'codex', createdAt:at, missing:false, modifiedAt:at, size:2048, fromAgentCopy:true })
  window.fetch = async request => {
    const { pathname, searchParams } = new URL(typeof request === 'string' ? request : request.url ?? String(request), location.href)
    if (Number(searchParams.get('waitMs'))) return new Promise(() => {})
    if (pathname.endsWith('/artifacts')) return Response.json({ ok:true, workspaceId:'w1', documents:[made('chat-a'), made('chat-b')], pages:[], boards:[] })
    if (pathname.endsWith('/reactions')) return Response.json({ ok:true, reactions:[] })
    return Response.json({ ok:false }, { status:404 })
  }
  const saved = ${SAVED}
  // The turn as this window's own send draws it: before the run is known, while it writes, and once it has ended.
  const draft = { body:'Where are we?', modelId:'gpt-5.6-codex', title:'Prompt', createdAt:at, attachments:[] }
  const entryIds = buildAgentChatLifecycleEntryIds({ prefix:'desktop', draftId:'d1' })
  const sent = buildAgentChatLifecycleInitialEntries({ draft, entryIds, assistantCreatedAt:at })
  let writing = sent
  bindAgentChatLifecycleAssistantRun(sent, sent, 'run_told', bound => { writing = sent.map(entry => bound.find(next => next.id === entry.id) ?? entry) })
  writing = writing.map(entry => entry.role === 'assistant' ? { ...entry, body:'Both agents', status:'responding' } : entry)
  const ended = buildAgentChatLifecycleCompletedEntries({ draft, entryIds, assistantBody:'Both agents finished.', assistantCreatedAt:at, runId:'run_told' })
  const states = { writing:{ entries:[], localEntries:writing }, ended:{ entries:[], localEntries:ended }, both:{ entries:saved, localEntries:ended }, reopened:{ entries:saved, localEntries:[] },
    older:{ entries:saved.slice(0, 1), localEntries:[] } }
  const source = id => ({ agentId:id, conversationId:'chat-' + id, title:'Work ' + id, event:'finished', atMs:Date.parse(at) })
  const check = { outcome:'passed', verification:'passed', evidence:{ kind:'command', command:'npm test', covers:'The start works.', exitCode:0 } }
  const overview = corrections => ({ corrections, answerSources:[{ runId:'run_told', sources:[source('a'), source('b')] }],
    tasks:[{ assignmentId:'a', conversationId:'chat-a', title:'Work a', check }] })
  const noop = () => {}
  const workspace = { id:'w1', rootDir:'C:/fixture' }
  const scrollRef = { current:null }
  const presentation = { labels:new Map(), dividers:new Map() }
  const translator = { t:key=>key, has:()=>false, formattingLocale:'en-US' }
  function Fixture() {
    const [state, setState] = React.useState('writing')
    const [corrections, setCorrections] = React.useState([])
    window.__show = (next, corrected = []) => flushSync(() => { setState(next); setCorrections(corrected) })
    const { entries, localEntries } = states[state], live = state === 'writing'
    const readModel = projectCodevalancheStudioConversationReadModel({ serverEntries:entries, localEntries, isServerChatTurn:isVisibleChatConversationEntry })
    const windowed = resolveCodevalancheTranscriptWindow({ totalTurns:readModel.turns.length, extendedBy:1000 })
    const split = splitCodevalancheTranscriptTurns(readModel.turns, windowed)
    const input = {
      selectedWorkspace:workspace, conversationId:'coord', conversation:{ id:'coord', workspaceId:'w1', entries }, localEntries,
      agentLoopHistory:[], desktopAgentRunHistory:[], pendingPromptAttachments:[], queuedPrompts:[],
      latestReviewCompare:null, latestReviewRunId:null, copiedChatMessageId:null,
      collapsedChangedFilesByMessageId:{}, aiReviewDecisions:{}, aiReviewComments:{},
      chatScrollRef:scrollRef, isRunningAgent:live, showInitialBrief:false, admittedDesktopRunId:live ? 'run_told' : null,
      pendingPrompt:null, latestRun:null, activityLedger:null, desktopAgentProjection:null,
      runningMode:'write', runningElapsedMs:0, runningStatusLabel:'', showScrollToBottom:false,
      onCopyChatMessage:noop, onBranchChatMessage:noop, onToggleChangedFiles:noop, onUndoChangedFiles:noop,
      onReviewFileDecision:noop, onReviewHunkDecision:noop, onApplyHunkChoices:noop,
      onReviewHunkComment:noop, onReviewHunkCommentEdit:noop, onReviewHunkCommentDelete:noop,
      onScroll:noop, onWheel:noop, onScrollToBottom:noop,
    }
    return <TooltipProvider><CodevalancheStudioArtifactsProvider workspaceId="w1" workspaceRoot="C:/fixture" conversationId="coord" visible={false} paneOpen={false} onOpen={noop} onShowInFiles={noop}>
      <CodevalancheStudioCoordinatorContext.Provider value={{ workspaceId:'w1', conversationId:'coord', openThread:noop, overview:overview(corrections) }}>
      <div style={{ height:600, display:'flex', flexDirection:'column' }}><CodevalancheStudioChatTranscriptView {...{
        input, chatTranscriptSurfaceId:'chat', conversationEntries:entries, collapsedConversationTurns:[],
        renderedConversationTurns:split.rendered, visibleConversationTurns:readModel.turns, visibleLocalEntries:localEntries,
        deferredTranscriptSize:split.rendered.length, followUpNotice:null, handleQuoteSelection:noop, hasVisibleThreadContent:true,
        isNewConversationDraft:false, latestRunAlreadyInConversation:false, openAttachmentPreview:noop, pendingPromptAlreadyInConversation:false,
        selectedChatModelDriverId:'codex', shouldRenderResponseTimeline:false, shouldShowActivityLedgerInThread:false, studioTranslator:translator,
        terminalVerdictAlreadyInTranscript:false, transcriptOriginLabelByEntryId:presentation.labels, transcriptOriginPresentation:presentation,
        transcriptWindow:{ window:windowed, showEarlier:noop, showAll:noop },
      }} /></div></CodevalancheStudioCoordinatorContext.Provider></CodevalancheStudioArtifactsProvider></TooltipProvider>
  }
  createRoot(document.getElementById('root')).render(<Fixture />)
  window.__ready = true
`

test("the Coordinator's answer shows its sources, proof and variants once it has ended and after the chat is opened again", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    entry: ENTRY,
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/dynamic": `const React=require("react"); module.exports = load => {
        const View=React.lazy(()=>load().then(value=>({default:value.default || value})))
        return props=>React.createElement(React.Suspense,{fallback:null},React.createElement(View,props))
      }`,
      "next/link": "const React=require('react');exports.__esModule=true;exports.default=props=>React.createElement('a',props);",
      "next/navigation": "exports.useRouter=()=>({push(){}});exports.usePathname=()=>'/studio';exports.useSearchParams=()=>new URLSearchParams();",
      "mermaid": "exports.__esModule=true;exports.default={initialize(){},render(){throw Error('no diagrams in this fixture')}};",
    },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": `${CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB}
      const fullTranslator = { locale:'en', formattingLocale:'en-US', pseudo:false, t:translate, has:key=>COPY[key]!==undefined };
      exports.useCodevalancheStudioLocalization = () => ({ translator:fullTranslator, t:translate });` },
  }, { viewport: { width: 760, height: 640 } })
  page.setDefaultTimeout(8_000)
  const answers = page.getByTestId("studio-chat-message-assistant")
  const show = (state: string, corrections: object[] = []) => page.evaluate(([next, corrected]) => (window as any).__show(next, corrected), [state, corrections] as const)
  const under = ["answer-sources", "answer-proof", "answer-compare-variants"]
  const shown = async (state: string) => {
    for (const id of under) await page.getByTestId(id).first().waitFor().catch(() => assert.fail(`${state}: ${id} is missing`))
    for (const id of under) assert.equal(await page.getByTestId(id).count(), 1, `${state}: ${id}`)
    assert.equal(await page.getByTestId("answer-sources").evaluate(el => {
      const row = Array.from(document.querySelectorAll('[data-testid="studio-chat-message-assistant"]')).find(el => !el.textContent?.includes("An older summary"))!
      return !!(el.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING)
    }),true, "sources before the answer")
    assert.equal(await page.getByTestId("answer-proof").evaluate(el => {
      const row = Array.from(document.querySelectorAll('[data-testid="studio-chat-message-assistant"]')).find(el => !el.textContent?.includes("An older summary"))!
      return !!(el.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_PRECEDING)
    }),true, "existing review stays below the answer")
  }
  await answers.first().waitFor()
  assert.equal(await page.getByTestId("answer-sources").count(), 0, "nothing stands under words still being written")
  await show("ended")
  await shown("just ended")
  assert.equal(await page.getByTestId("answer-sources").innerText(), "2 threads")
  await show("both")
  await shown("the saved copy arrives beside the one on screen")
  await show("reopened")
  await shown("opened again")
  await show("reopened", [{ seq: 1, wrong: "Both agents finished.", correction: "One agent finished.", atMs: Date.parse("2026-11-28T10:03:00.000Z") }])
  await page.getByTestId("coordinator-corrected-message").waitFor()
  await shown("a corrected answer")
  await show("older")
  assert.match(await answers.innerText(), /An older summary/)
  for (const id of under) assert.equal(await page.getByTestId(id).count(), 0, `an answer saved without its run has no ${id}`)
  assert.deepEqual(errors, [])
})
