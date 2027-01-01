// "Send now" and the X share a line with the message's own hover bar (time,
// Copy). Found in the running app on 29 Dec 2026: the bar lay over them, so
// neither could be pressed. The real message and the real frame, real pointer.
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

const bundle = () => buildCodevalancheChromiumBundle({
  stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "lib/localization/codevalancheLocalizationRuntime": 'exports.useCodevalancheTextDirection=()=>"ltr";',
  },
  entry: `
  window.__pressed=[];window.fetch=async()=>new Response('{}',{status:404,headers:{'content-type':'application/json'}});
  import React from 'react';import {createRoot} from 'react-dom/client';
  import {ChatMessage} from '@/app/studio/_components/CodevalancheStudioChatTimeline';
  import {CodevalancheStudioMidRunMessageFrame} from '@/app/studio/_components/CodevalancheStudioMidRunMessage';
  import {UnreadMessageContext,UnreadSentMessageActions} from '@/app/studio/_components/UnreadMessageActions';
  import {presentCodevalancheStudioMidRunSteer} from '@/app/studio/_components/codevalancheStudioMidRunMessageModel';
  const no=()=>{};const base={createdAt:"2026-12-29T10:08:00.000Z",title:'',workspaceId:'w1',conversationId:'c1',copied:false,onCopy:()=>window.__pressed.push('copy'),onBranch:no,changedPaths:[],changedFiles:[],changedFileDiffs:[],
    changedFilesCollapsed:true,onToggleChangedFiles:no,onUndoChangedFiles:no,onReviewFileDecision:no,onReviewHunkDecision:no,onApplyHunkChoices:no,onReviewHunkComment:no,
    onReviewHunkCommentEdit:no,onReviewHunkCommentDelete:no,aiReviewDecisions:{},aiReviewComments:{}};
  const press=name=>async()=>{window.__pressed.push(name)};
  const controls={liveRunId:'r1',sendNow:press('now'),takeBack:press('back'),sendRowNow:press('row'),takeRowBack:async()=>true};
  createRoot(document.getElementById('root')).render(<UnreadMessageContext.Provider value={controls}>
    <CodevalancheStudioMidRunMessageFrame testId="sent" presentation={presentCodevalancheStudioMidRunSteer({state:'steering'})}
      waitingActions={<UnreadSentMessageActions message={{runId:'r1',messageId:'m1',body:'First'}}/>}>
      <ChatMessage {...base} id="u1" role="user" body="First message"/>
    </CodevalancheStudioMidRunMessageFrame></UnreadMessageContext.Provider>);window.__ready=true;`,
})

for (const [direction, width] of [["ltr", 720], ["rtl", 720], ["ltr", 340]] as const) test(`Send now, the X and Copy can all be pressed: ${direction}, ${width} px`, async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await bundle(), {
    initialCss: await motionRegressionCss(), language: "en", theme: "light", viewport: { width, height: 500 },
  })
  await page.evaluate(dir => { document.documentElement.dir = dir }, direction)
  const sent = page.getByTestId("sent")
  // A press lands only if the pointer really meets the button.
  await sent.getByTestId("codevalanche-unread-message-send-now").click({ timeout: 3000 })
  await sent.getByTestId("codevalanche-unread-message-take-back").click({ timeout: 3000 })
  await sent.getByText("First message").hover()
  await sent.getByRole("button", { name: "Copy message" }).click({ timeout: 3000 })
  assert.deepEqual(await page.evaluate(() => (window as any).__pressed), ["now", "back", "copy"])
  const apart = await sent.evaluate(frame => {
    const line = frame.querySelector("[data-testid='codevalanche-mid-run-message-meta']")!.getBoundingClientRect()
    const copy = frame.querySelector("[data-testid='studio-chat-message-actions'] button")!.getBoundingClientRect()
    return copy.right <= line.left + 1 || copy.left >= line.right - 1
  })
  assert.ok(apart, "the hover bar stands beside the line, not under it")
})
