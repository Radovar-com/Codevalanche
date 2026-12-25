import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"

import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

/**
 * Maintainer, 23 Dec 2026: "look how big a gap is shown" -- between "Working in
 * <folder>" and "Working · 14s". The run's answer already stood in the
 * conversation without a word in it, and took the air of a message on both
 * sides. The real transcript, its stylesheet and the live line, in Chromium.
 *
 * CODEVALANCHE_EMPTY_ANSWER_SHOTS=<folder> also writes the two screenshots.
 */
const ENTRY = `
  import React from 'react'
  import { createRoot } from 'react-dom/client'
  import { flushSync } from 'react-dom'
  import { TooltipProvider } from '@/components/ui/tooltip'
  import { CodevalancheStudioChatTranscriptView } from '@/app/studio/_components/CodevalancheStudioChatTranscriptView'
  import { isVisibleChatConversationEntry } from '@/app/studio/_components/codevalancheStudioChatPanelModel'
  import { projectCodevalancheStudioConversationReadModel } from '@/app/studio/_components/containers/codevalancheStudioConversationProjection'
  import { resolveCodevalancheTranscriptWindow, splitCodevalancheTranscriptTurns } from '@/app/studio/_components/transcript/visibleWindow.ts'
  // The page has no server behind it: what the transcript asks for is answered here, never by a network.
  window.__unanswered = []
  window.fetch = async request => {
    const { pathname, searchParams } = new URL(typeof request === 'string' ? request : request.url ?? String(request), location.href)
    const answer = pathname === '/api/codevalanche/auth/session' ? { ok:true, session:null }
      : pathname.endsWith('/reactions') ? { ok:true, reactions:[] }
      : pathname.endsWith('/agent-turns') ? { ok:true, turn:null }
      : pathname === '/api/codevalanche-desktop/browser/consent' ? { ok:true, requests:[], cursor:'0' } : null
    // The server holds a consent question open until there is one; here there never is.
    if (Number(searchParams.get('waitMs'))) return new Promise(() => {})
    // The run has written no step yet.
    if (pathname.endsWith('/steps')) return Response.json({ ok:false, error:'run_steps_not_found' }, { status:404 })
    if (answer) return Response.json(answer)
    window.__unanswered.push(pathname)
    return Response.json({ ok:false }, { status:404 })
  }
  const noop = () => {}
  const workspace = { id:'workspace', rootDir:'C:/fixture' }
  const scrollRef = { current:null }
  const presentation = { labels:new Map(), dividers:new Map() }
  const translator = { t:key=>key, has:()=>false, formattingLocale:'en-US' }
  const entries = [{ id:'question', kind:'user', title:'You', body:'Add a dark theme.', createdAt:'2026-12-23T07:00:00.000Z', relatedId:null, status:'success', attachments:[], changedPaths:[], changedFiles:[], changedFileDiffs:[] }]
  function Fixture() {
    const [body, setBody] = React.useState('')
    window.__say = text => flushSync(() => setBody(text))
    const localEntries = [{ id:'answer', role:'assistant', title:'Assistant', body, createdAt:'2026-12-23T07:00:01.000Z', runId:'run', modelId:'fixture', status:'responding' }]
    const readModel = projectCodevalancheStudioConversationReadModel({ serverEntries:entries, localEntries, isServerChatTurn:isVisibleChatConversationEntry })
    const windowed = resolveCodevalancheTranscriptWindow({ totalTurns:readModel.turns.length, extendedBy:1000 })
    const split = splitCodevalancheTranscriptTurns(readModel.turns, windowed)
    const input = {
      selectedWorkspace:workspace, conversationId:'conversation', conversation:{ id:'conversation', workspaceId:workspace.id, entries }, localEntries,
      agentLoopHistory:[], desktopAgentRunHistory:[], pendingPromptAttachments:[], queuedPrompts:[],
      latestReviewCompare:null, latestReviewRunId:null, copiedChatMessageId:null,
      collapsedChangedFilesByMessageId:{}, aiReviewDecisions:{}, aiReviewComments:{},
      chatScrollRef:scrollRef, isRunningAgent:true, showInitialBrief:false, admittedDesktopRunId:'run',
      pendingPrompt:null, latestRun:null, activityLedger:null,
      desktopAgentProjection:{ runId:'run', status:'running_external_agent', childActivities:[], agentPlan:null, runFolder:'D:\\\\Projects\\\\Shop' },
      runningMode:'write', runningElapsedMs:14000, runningStatusLabel:'', showScrollToBottom:false,
      onCopyChatMessage:noop, onBranchChatMessage:noop, onToggleChangedFiles:noop, onUndoChangedFiles:noop,
      onReviewFileDecision:noop, onReviewHunkDecision:noop, onApplyHunkChoices:noop,
      onReviewHunkComment:noop, onReviewHunkCommentEdit:noop, onReviewHunkCommentDelete:noop,
      onScroll:noop, onWheel:noop, onScrollToBottom:noop,
    }
    return <TooltipProvider><div style={{ height:420, display:'flex', flexDirection:'column' }}><CodevalancheStudioChatTranscriptView {...{
      input, chatTranscriptSurfaceId:'chat', conversationEntries:entries, collapsedConversationTurns:[],
      renderedConversationTurns:split.rendered, visibleConversationTurns:readModel.turns, visibleLocalEntries:localEntries,
      deferredTranscriptSize:split.rendered.length, followUpNotice:null, handleQuoteSelection:noop, hasVisibleThreadContent:true,
      isNewConversationDraft:false, latestRunAlreadyInConversation:false, openAttachmentPreview:noop, pendingPromptAlreadyInConversation:false,
      selectedChatModelDriverId:'codex', shouldRenderResponseTimeline:true, shouldShowActivityLedgerInThread:false, studioTranslator:translator,
      terminalVerdictAlreadyInTranscript:false, transcriptOriginLabelByEntryId:presentation.labels, transcriptOriginPresentation:presentation,
      transcriptWindow:{ window:windowed, showEarlier:noop, showAll:noop },
    }} /></div></TooltipProvider>
  }
  createRoot(document.getElementById('root')).render(<Fixture />)
  window.__ready = true
`

test("an answer without a word in it takes no room between the folder line and the live line", async t => {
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
  }, { viewport: { width: 760, height: 440 }, theme: "dark" })
  const shots = getEnvironment().CODEVALANCHE_EMPTY_ANSWER_SHOTS
  const gaps = () => page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect()
    const folder = box("[data-testid='codevalanche-run-folder-line']")
    const live = box("[data-testid='codevalanche-response-timeline']")
    const answer = box("[data-testid='studio-chat-message-assistant']")
    return { aboveFolder: folder.top - box(".cv-user-bubble").bottom, folderToLive: live.top - folder.bottom, folderToAnswer: answer.top - folder.bottom, answer: answer.height, answerToLive: live.top - answer.bottom }
  })
  await page.getByTestId("codevalanche-run-folder-line").waitFor()
  await page.getByTestId("codevalanche-response-timeline").waitFor()
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const empty = await gaps()
  if (shots) await page.screenshot({ path: path.join(shots, "empty.png") })
  await page.evaluate(() => (window as unknown as { __say(text: string): void }).__say("I will start with the settings page."))
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const written = await gaps()
  if (shots) await page.screenshot({ path: path.join(shots, "written.png") })

  assert.equal(empty.answer, 0, "the answer stands there without a word")
  assert.ok(empty.folderToLive === 12, `the two lines stand together: ${JSON.stringify(empty)}`)
  assert.equal(written.aboveFolder, empty.aboveFolder, "nothing above moves when the first words come")
  // With words in it the answer has a message's air, as before.
  assert.ok(written.answer > 0 && written.folderToAnswer === 24 && written.answerToLive === 36, JSON.stringify(written))
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __unanswered: string[] }).__unanswered), [], "every request is answered by the test")
  assert.deepEqual(errors, [])
})
