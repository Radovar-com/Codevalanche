import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

// Maintainer, 13 Nov 2026 (1.1.68): Stop alone takes the end of the line, no empty place after it.
// Maintainer, 14 Nov 2026: one button, like Claude. While a run goes, the end of the line holds
// Stop when the box is empty and Send ALONE when there is something to send; Stop is back as
// soon as the box is empty again, and the draft keeps its width throughout. Escape stops while
// typing (tests/codevalanche-composer-fast-request-mounted.test.mts, "Escape in the prompt stops...").
test("a running composer has one button at the end: Stop when empty, Send alone when there is a draft", async t => {
  const { page, errors } = await mountMotionRegression(t, { entry: `
    import React from 'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';
    import{TooltipProvider}from'@/components/ui/tooltip';
    import{CodevalancheStudioComposerEditorRow}from'@/app/studio/_components/CodevalancheStudioComposerEditorRowView';
    import{AgentChatStopPresentation,useAgentChatStopRunActions}from'@/app/studio/_components/containers/agentChatStopRunActions';
    import{createAgentChatAdmissionCancelLatch}from'@/app/studio/_components/containers/agentChatRunReceipts';
    const pressedAt = "2026-11-29T12:00:00.000Z";
    const firstRun = {runId:"run_visible",status:"running_external_agent"};
    let visibleNow = firstRun, clock = Date.parse(pressedAt);
    const scope = {workspaceId:"project",conversationId:"conversation",conversationKey:"project:conversation"};
    window.__stopRequests=[];
    window.__stopCalls=[];
    window.__stopQueueRequests=0;
    window.fetch=async (input,init)=>{
      const path=new URL(String(input),location.href).pathname;
      if (path.endsWith("/cancel")) {
        window.__stopCalls.push("owner");
        const {pressedAt,reason}=JSON.parse(init.body);
        window.__stopRequests.push({path,method:init.method,pressedAt,reason});
        return Response.json({ok:false,error:"run_terminal:run_visible:run.finished"});
      }
      if (path.endsWith("/prompt-queue")) {
        window.__stopQueueRequests++;
        return Response.json({ok:true,snapshot:{rows:[],dispatchPaused:true,dispatchPauseReason:"stopped"}});
      }
      return Response.json({ok:true,settings:{}});
    };
    const noop=()=>{};
    const admissionCancelLatchRef={current:createAgentChatAdmissionCancelLatch()};
    function App(){const[draft,setDraft]=React.useState(''),[owned,setOwned]=React.useState(true),ref=React.useRef(null);
    const [visible,setVisible]=React.useState(firstRun);
    visibleNow=visible;
    const {handleStopAgentRun,stopFeedbackRunId}=useAgentChatStopRunActions({
      captureGoalScope:()=>scope,isGoalScopeCurrent:()=>true,getActiveRunContext:()=>scope,
      input:{setError:noop},activeStudioRunRegistry:{getServerRunId:()=>"run_queued",getController:()=>null,abort:noop},
      activeConversationKey:scope.conversationKey,desktopAgentProjection:visible,readDesktopAgentProjection:()=>visibleNow,
      setDesktopAgentProjection:noop,dispatchChatActionForConversation:noop,router:{refresh:noop},
      admissionCancelLatchRef,now:()=>clock,
    });
      window.__setDraft=value=>flushSync(()=>setDraft(value));window.__useStopProp=()=>flushSync(()=>setOwned(false));
      window.__advanceStopRun=()=>{
        clock+=50;
        flushSync(()=>setVisible({...firstRun,runId:"run_queued"}));
      };
      const form=<form style={{padding:24,width:640}} onSubmit={event=>event.preventDefault()}>
      <CodevalancheStudioComposerEditorRow input={{selectedWorkspace:{id:'project'},agentPrompt:draft,onChangeAgentPrompt:setDraft,chatInputRef:ref,isRunningAgent:true,isSubmittingPrompt:false,onStopAgentRun:()=>window.__stopCalls.push('direct'),followUpCapability:{effectiveBehavior:'steer',steerSupported:true}}}
      stopOrRedirect={()=>window.__stopCalls.push('redirect')}
      canQueuePrompt={draft.length>0} canSubmitPrompt={draft.length>0} composerReadOnlyReason={null} composerTextareaDisabled={false} followUpNotice={null} isNewConversationDraft={false} slashCommandMenuOpen={false} slashMenuCommands={[]}
      handleComposerKeyDown={noop} handlePasteAttachment={noop} setSlashCommandTriggerFromTextarea={noop} syncAgentPromptFromTextarea={noop}/></form>;
      return <TooltipProvider>{owned?<AgentChatStopPresentation stop={handleStopAgentRun} feedbackRunId={stopFeedbackRunId}>{form}</AgentChatStopPresentation>:form}</TooltipProvider>}
    createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;` }, {
    origin: "https://codevalanche-component.test",
    viewport: { width: 800, height: 650 },
    fakeClock: true,
  })
  const stop = page.getByRole("button", { name: "Stop generating", exact: true })
  const send = page.getByRole("button", { name: "Send message", exact: true })
  const slot = page.getByTestId("codevalanche-composer-send-slot")
  const textbox = page.getByRole("textbox")
  await stop.waitFor()
  const end = (box: { x: number; width: number } | null) => (box ? box.x + box.width : NaN)
  const slotButtons = () => slot.locator("button").count()

  assert.equal(await send.count(), 0, "an empty running composer has nothing to send")
  assert.equal(await slotButtons(), 1, "one button")
  assert.ok(Math.abs(end(await stop.boundingBox()) - end(await slot.boundingBox())) <= 1, "Stop stands at the end of the line")
  const emptyWidth = (await textbox.boundingBox())!.width
  await stop.press("Enter")
  await page.waitForFunction(() => (window as any).__stopRequests.length === 1, undefined, { timeout: 5_000 })
  assert.deepEqual(await page.evaluate(() => (window as any).__stopCalls), ["owner"])
  assert.deepEqual(await page.evaluate(() => (window as any).__stopRequests), [{
    path: "/api/codevalanche-desktop/agent/runs/run_visible/cancel",
    method: "POST",
    pressedAt: "2026-11-29T12:00:00.000Z",
    reason: "user",
  }])
  await textbox.evaluate((element) => { (element as HTMLTextAreaElement).value = "just typed" })
  await stop.press("Enter")
  assert.deepEqual(await page.evaluate(() => (window as any).__stopCalls), ["owner", "redirect"])
  await stop.click()
  assert.deepEqual(await page.evaluate(() => (window as any).__stopCalls), ["owner", "redirect", "redirect"])

  await page.evaluate(() => (window as any).__setDraft("one more requirement"))
  await send.waitFor()
  assert.equal(await stop.count(), 0, "no Stop button while there is something to send")
  assert.equal(await slotButtons(), 1, "still one button")
  assert.ok(Math.abs(end(await send.boundingBox()) - end(await slot.boundingBox())) <= 1, "Send takes the end place")
  assert.equal((await textbox.boundingBox())!.width, emptyWidth, "the draft keeps its width")

  await page.evaluate(() => (window as any).__setDraft(""))
  await stop.waitFor()
  assert.equal(await send.count(), 0)
  assert.ok(Math.abs(end(await stop.boundingBox()) - end(await slot.boundingBox())) <= 1, "cleared again, Stop is back at the end")
  assert.equal((await textbox.boundingBox())!.width, emptyWidth)
  await stop.evaluate(element => { (element as HTMLButtonElement).dataset.stopPressWitness = "visible" })
  const box = await stop.boundingBox()
  assert.ok(box)
  const queueRequests = await page.evaluate(() => (window as any).__stopQueueRequests)
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.evaluate(() => (window as any).__advanceStopRun())
  assert.equal(await stop.getAttribute("data-stop-press-witness"), "visible")
  await page.mouse.up()
  await page.waitForFunction(() => (window as any).__stopRequests.length === 2, undefined, { timeout: 5_000 })
  assert.deepEqual(await page.evaluate(() => (window as any).__stopRequests[1]), {
    path: "/api/codevalanche-desktop/agent/runs/run_visible/cancel",
    method: "POST",
    pressedAt: "2026-11-29T12:00:00.000Z",
    reason: "user",
  })
  assert.equal(await page.evaluate(() => (window as any).__stopQueueRequests), queueRequests)

  await page.evaluate(() => (window as any).__useStopProp())
  await stop.press("Enter")
  assert.deepEqual(await page.evaluate(() => (window as any).__stopCalls), ["owner", "redirect", "redirect", "owner", "direct"])
  assert.deepEqual(errors.filter(error => !error.includes("/api/codevalanche-desktop/settings")), [])
})
