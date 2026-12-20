import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

// COR-Y (repetiție 1.1.78.6, Proba Coordonator, pas „stop-export”): the person opens the Coordinator's worker
// "Export" while its turn waits for the agent's first reply. The page loads with an empty box; a moment later the
// run is discovered and Stop takes the voice/Send place. The person presses Stop ~60–230 ms after it appeared.
// RETIRED: the send-gesture guard (SOL-24n 0029) swallowed that press, because it counted from the moment Stop
// appeared and not from a send. No cancel left the window: no run.cancel.requested, no interrupt, the worker kept
// working with Stop shown. The guard is for a press that belongs to the person's OWN send; with nothing sent in
// this composer, the first press on Stop stops the run it names, at once and exactly once.
test("Stop stops at the first press, on a discovered run and right after the composer's own send (COR-STOP5)", async t => {
  const { page, errors } = await mountMotionRegression(t, { entry: `
    import React from 'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';
    import{TooltipProvider}from'@/components/ui/tooltip';
    import{CodevalancheStudioComposerEditorRow}from'@/app/studio/_components/CodevalancheStudioComposerEditorRowView';
    import{AgentChatStopPresentation,useAgentChatStopRunActions}from'@/app/studio/_components/containers/agentChatStopRunActions';
    import{createAgentChatAdmissionCancelLatch}from'@/app/studio/_components/containers/agentChatRunReceipts';
    const scope = {workspaceId:"project",conversationId:"export",conversationKey:"project:export"};
    const worker = {runId:"run_missions_export",status:"running_external_agent"};
    let visibleNow = null;
    window.__cancels=[];
    window.fetch=async (input,init)=>{
      const path=new URL(String(input),location.href).pathname;
      if (path.endsWith("/cancel")) {
        const runId=decodeURIComponent(path.split("/").at(-2));
        window.__cancels.push(runId);
        return Response.json({ok:true,runId,stoppedRunId:runId,queuePause:{attempted:true,paused:true},state:{runId,status:"cancelled"}});
      }
      if (path.endsWith("/prompt-queue")) return Response.json({ok:true,snapshot:{rows:[],dispatchPaused:true,dispatchPauseReason:"stopped"}});
      return Response.json({ok:true,settings:{}});
    };
    const noop=()=>{};
    const admissionCancelLatchRef={current:createAgentChatAdmissionCancelLatch()};
    function App(){
      const [state,setState]=React.useState({running:false,draft:'',projection:null}),ref=React.useRef(null);
      visibleNow=state.projection;
      const {handleStopAgentRun,stopFeedbackRunId}=useAgentChatStopRunActions({
        captureGoalScope:()=>scope,isGoalScopeCurrent:()=>true,getActiveRunContext:()=>scope,
        input:{setError:noop},activeStudioRunRegistry:{getServerRunId:()=>null,getController:()=>null,abort:noop},
        activeConversationKey:scope.conversationKey,desktopAgentProjection:state.projection,readDesktopAgentProjection:()=>visibleNow,
        setDesktopAgentProjection:noop,dispatchChatActionForConversation:noop,router:{refresh:noop},
        admissionCancelLatchRef,
      });
      // The worker window opens on an empty box; then the engine reports the run that is already going.
      window.__discover=()=>flushSync(()=>setState({running:true,draft:'',projection:worker}));
      // The person's own send: the box had words, it empties and the run starts in the same place.
      window.__typed=()=>flushSync(()=>setState({running:false,draft:'Reply exactly PING.',projection:null}));
      window.__send=()=>flushSync(()=>setState({running:true,draft:'',projection:{...worker,runId:'run_own_send'}}));
      return <TooltipProvider><AgentChatStopPresentation stop={handleStopAgentRun} feedbackRunId={stopFeedbackRunId}>
        <form style={{padding:24,width:640}} onSubmit={event=>event.preventDefault()}>
        <CodevalancheStudioComposerEditorRow input={{selectedWorkspace:{id:'project'},agentPrompt:state.draft,onChangeAgentPrompt:noop,chatInputRef:ref,isRunningAgent:state.running,isSubmittingPrompt:false,onStopAgentRun:()=>handleStopAgentRun(),followUpCapability:{effectiveBehavior:'steer',steerSupported:true}}}
        canQueuePrompt={state.draft.length>0} canSubmitPrompt={state.draft.length>0} composerReadOnlyReason={null} composerTextareaDisabled={false} followUpNotice={null} isNewConversationDraft={false} slashCommandMenuOpen={false} slashMenuCommands={[]}
        handleComposerKeyDown={noop} handlePasteAttachment={noop} setSlashCommandTriggerFromTextarea={noop} syncAgentPromptFromTextarea={noop}/></form>
      </AgentChatStopPresentation></TooltipProvider>}
    createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;` }, {
    origin: "https://codevalanche-component.test",
    viewport: { width: 800, height: 650 },
    fakeClock: true,
  })
  const stop = page.getByRole("button", { name: "Stop generating", exact: true })
  const send = page.getByRole("button", { name: "Send message", exact: true })
  const cancels = () => page.evaluate(() => [...(window as any).__cancels] as string[])

  // The worker's window: empty box, nothing sent from here. The run is discovered and Stop appears.
  await send.waitFor()
  const box = (await send.boundingBox())!
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
  await page.evaluate(() => (window as any).__discover())
  await stop.waitFor()
  // The press lands right away, as in the probe (no time passes on the fake clock).
  await page.mouse.click(x, y)
  await page.waitForFunction(() => (window as any).__cancels.length > 0, undefined, { timeout: 5_000 }).catch(() => undefined)
  console.log(`discovered-run press: cancels=${JSON.stringify(await cancels())}`)
  assert.deepEqual(await cancels(), ["run_missions_export"], "the first press on Stop reaches the discovered run, exactly once")

  // COR-STOP5 (Maintainer, 6 Dec 2026: "fără pauză"): the send-gesture pause is gone, so a click right after
  // the composer's own send stops that new turn too, at the first press.
  await page.evaluate(() => (window as any).__typed())
  await send.waitFor()
  await page.evaluate(() => (window as any).__send())
  await stop.waitFor()
  await page.mouse.click(x, y)
  await page.waitForFunction(() => (window as any).__cancels.length > 1, undefined, { timeout: 5_000 }).catch(() => undefined)
  assert.deepEqual(await cancels(), ["run_missions_export", "run_own_send"], "Enter then a click: Stop answers the first press")
  assert.deepEqual(errors.filter(error => !error.includes("/api/codevalanche-desktop/settings")), [])
})
