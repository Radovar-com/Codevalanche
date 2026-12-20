import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

// Maintainer, 13 Nov 2026: the project Coordinator's composer showed Stop with an empty place to its right while
// the Coordinator worked. The Coordinator's composer is the Studio editor row with a voice mode owner (the
// round voice-start button lives in the same send slot when idle). Running with an empty draft and voice
// mode off, Stop takes the end of the line, like the chat's (205e24757).
test("the Coordinator composer, running with an empty draft and voice mode off, draws Stop at the end of the line", async t => {
  const { page, errors } = await mountMotionRegression(t, { entry: `
    import React from 'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';
    import{TooltipProvider}from'@/components/ui/tooltip';
    import{CodevalancheStudioComposerEditorRow}from'@/app/studio/_components/CodevalancheStudioComposerEditorRow';
    import{publishCodevalancheVoiceModeSlot}from'@/app/studio/_components/codevalancheVoiceModeSlot';
    window.fetch=async()=>Response.json({ok:true,settings:{}});
    const noop=()=>{};
    // Voice mode is available here (the idle composer shows its round start button) but not running.
    publishCodevalancheVoiceModeSlot('coordinator',{running:false,mood:'off',paused:false,start:()=>{window.__voiceStarts=(window.__voiceStarts||0)+1},stop:noop,
      readLevel:()=>null,shortcutLabel:null,stopTitle:'Stop voice mode',noticeId:null,setTyping:noop,isSpoken:()=>false});
    function App(){const[draft,setDraft]=React.useState(''),[running,setRunning]=React.useState(true),ref=React.useRef(null);
      window.__set=v=>flushSync(()=>{if('draft'in v)setDraft(v.draft);if('running'in v)setRunning(v.running)});
      return <TooltipProvider><form style={{padding:24,width:640}} onSubmit={event=>event.preventDefault()}>
      <CodevalancheStudioComposerEditorRow voiceModeOwnerId="coordinator" input={{selectedWorkspace:{id:'project'},conversationId:'coord',agentPrompt:draft,onChangeAgentPrompt:setDraft,chatInputRef:ref,isRunningAgent:running,isSubmittingPrompt:false,onStopAgentRun:noop,pendingAttachments:[],followUpCapability:{effectiveBehavior:'steer',steerSupported:true}}}
      canQueuePrompt={running&&draft.length>0} canSubmitPrompt={draft.length>0} composerReadOnlyReason={null} composerTextareaDisabled={false} followUpNotice={null} isNewConversationDraft={false} slashCommandMenuOpen={false} slashMenuCommands={[]}
      handleComposerKeyDown={noop} handlePasteAttachment={noop} setSlashCommandTriggerFromTextarea={noop} syncAgentPromptFromTextarea={noop}/></form></TooltipProvider>}
    createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;` }, { viewport: { width: 800, height: 650 } })
  const stop = page.getByRole("button", { name: "Stop generating", exact: true })
  const send = page.getByRole("button", { name: "Send message", exact: true })
  const slot = page.getByTestId("codevalanche-composer-send-slot")
  const end = (box: { x: number; width: number } | null) => (box ? box.x + box.width : NaN)
  await stop.waitFor()

  assert.equal(await page.getByTestId("composer-voice-mode-start").count(), 0, "no voice start while the Coordinator works")
  assert.ok(Math.abs(end(await stop.boundingBox()) - end(await slot.boundingBox())) <= 1, "Stop alone stands at the end of the line")

  await page.evaluate(() => (window as any).__set({ draft: "one more requirement" }))
  await send.waitFor()
  assert.ok(Math.abs(end(await send.boundingBox()) - end(await slot.boundingBox())) <= 1, "Send takes the end place")
  // One button, like Claude (Maintainer, 14 Nov 2026): with something to send, Send has the place and Stop is not
  // drawn (Escape still stops); Stop comes back when the box is emptied. Retired: Stop beside Send (13 Nov).
  assert.equal(await stop.count(), 0, "Send alone while there is something to send")
  await page.evaluate(() => (window as any).__set({ draft: "" }))
  await stop.waitFor()
  assert.equal(await send.count(), 0, "Stop is back when the box is emptied")

  // Idle again with an empty draft: the round voice start is back in the slot (the Coordinator keeps voice mode).
  await page.evaluate(() => (window as any).__set({ draft: "", running: false }))
  await page.getByTestId("composer-voice-mode-start").waitFor()
  assert.equal(await stop.count(), 0)
  assert.deepEqual(errors.filter(error => !error.includes("/api/codevalanche-desktop/settings")), [])
})
