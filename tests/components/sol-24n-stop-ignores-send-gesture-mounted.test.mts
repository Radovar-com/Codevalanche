import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

// SOL-24n 0029 (1.1.75 R2, D18 rounds 8/16, "oprit-dupa-enter-click"): Send becomes Stop in the
// same place the moment a message leaves. The 450 ms pause that ignored a click there is RETIRED by
// COR-STOP5 (Maintainer, 6 Dec 2026: "fără pauză"): it also swallowed a deliberate Stop right after a
// Ctrl+Enter queue. Stop now answers its first press, like Codex and Claude; the accepted cost is that
// the second click of a double-click on Send stops the new turn.
test("Stop answers its first press right after a send, by pointer and by keyboard", async t => {
  const { page, errors } = await mountMotionRegression(t, { entry: `
    import React from 'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';
    import{TooltipProvider}from'@/components/ui/tooltip';
    import{CodevalancheStudioComposerEditorRow}from'@/app/studio/_components/CodevalancheStudioComposerEditorRowView';
    window.fetch=async()=>Response.json({ok:true,settings:{}});window.__stops=0;
    function App(){const[state,setState]=React.useState({running:false,draft:'Reply exactly PING.'}),ref=React.useRef(null);const noop=()=>{};
      // The message leaves: the box empties and the run starts, so Send's place holds Stop.
      window.__send=()=>flushSync(()=>setState({running:true,draft:''}));
      window.__reset=()=>flushSync(()=>setState({running:false,draft:'Reply exactly PING.'}));
      window.__admit=()=>flushSync(()=>setState({running:false,admitting:true,draft:''}));
      return <TooltipProvider><form style={{padding:24,width:640}} onSubmit={event=>event.preventDefault()}>
      <CodevalancheStudioComposerEditorRow input={{selectedWorkspace:{id:'project'},agentPrompt:state.draft,onChangeAgentPrompt:noop,chatInputRef:ref,isRunningAgent:state.running,isSubmittingPrompt:state.admitting===true,isPendingInitialStartNow:()=>state.admitting===true,onStopAgentRun:()=>{window.__stops++},followUpCapability:{effectiveBehavior:'steer',steerSupported:true}}}
      canQueuePrompt={state.draft.length>0} canSubmitPrompt={state.draft.length>0} composerReadOnlyReason={null} composerTextareaDisabled={false} followUpNotice={null} isNewConversationDraft={false} slashCommandMenuOpen={false} slashMenuCommands={[]}
      handleComposerKeyDown={noop} handlePasteAttachment={noop} setSlashCommandTriggerFromTextarea={noop} syncAgentPromptFromTextarea={noop}/></form></TooltipProvider>}
    createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;` }, { viewport: { width: 800, height: 650 }, fakeClock: true })
  const send = page.getByRole("button", { name: "Send message", exact: true })
  const stop = page.getByRole("button", { name: "Stop generating", exact: true })
  const stops = () => page.evaluate(() => (window as any).__stops as number)
  await send.waitFor()
  const box = (await send.boundingBox())!
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]

  // Enter, then a click on the same place right away.
  await page.evaluate(() => (window as any).__send())
  await stop.waitFor()
  await page.mouse.click(x, y)
  assert.equal(await stops(), 1, "Enter then a click: Stop answers the first press, no pause")

  // A double-click: the first click sent, the second lands on Stop.
  await page.evaluate(() => (window as any).__reset())
  await send.waitFor()
  await page.mouse.move(x, y)
  await page.evaluate(() => (window as any).__send())
  await stop.waitFor()
  await page.mouse.click(x, y)
  assert.equal(await stops(), 2, "the second click of a double-click lands on Stop and stops (the accepted cost)")

  // The keyboard is never part of a pointer gesture: Stop focused and Enter stops at once.
  await page.evaluate(() => (window as any).__reset())
  await send.waitFor()
  await page.evaluate(() => (window as any).__send())
  await stop.focus()
  await page.keyboard.press("Enter")
  assert.equal(await stops(), 3, "Stop from the keyboard stops right away")
  await page.evaluate(() => (window as any).__reset())
  await send.waitFor()
  await page.evaluate(() => (window as any).__admit())
  await stop.focus()
  await page.keyboard.press("Enter")
  assert.equal(await stops(), 4, "Stop during admission reaches the pending attempt before it has a run ID")
  assert.deepEqual(errors.filter(error => !error.includes("/api/codevalanche-desktop/settings")), [])
})
