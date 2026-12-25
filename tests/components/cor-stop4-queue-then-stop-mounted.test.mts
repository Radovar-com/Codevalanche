import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

// COR-STOP4 (proba Chat pe 1.1.78.6 final3, pașii t05-stop-2 și t05-stop-3): agentul lucrează, Stop e vizibil.
// Persoana scrie un mesaj (Send ia locul lui Stop), îl pune în coadă cu Ctrl+Enter (căsuța se golește, Stop revine
// în același loc) și apasă Stop la ~335–350 ms după ce a revenit (cadrele video 4719/7139 față de composer-stop-mark).
// Garda gestului de trimitere (SOL-24n 0029, CodevalancheStudioComposerEditorRowView.tsx ComposerStopButton) socotește
// apăsarea parte din trimitere: nicio cerere /cancel nu pleacă, coada nu se oprește, tura merge până la capăt și
// mesajul din coadă pornește. În t05-stop-1 aceeași apăsare a venit la ~1050 ms (pasul t04 a stat între ele) și a oprit.
// Testul fixează exact această graniță pe lanțul real (rândul compozitorului -> AgentChatStopPresentation ->
// useAgentChatStopRunActions -> fetch /cancel). COR-STOP5 (Maintainer, 6 dec: „fără pauză”): garda e scoasă; apăsarea la
// 340 ms trebuie să oprească tura exact o dată. Pe baza veche (cu gardă) testul cade la prima verificare.
test("Stop pressed right after a Ctrl+Enter queue cancels the running run once, fast or slow (COR-STOP5: no send-gesture pause)", async t => {
  const { page, errors } = await mountMotionRegression(t, { entry: `
    import React from 'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';
    import{TooltipProvider}from'@/components/ui/tooltip';
    import{CodevalancheStudioComposerEditorRow}from'@/app/studio/_components/CodevalancheStudioComposerEditorRowView';
    import{AgentChatStopPresentation,useAgentChatStopRunActions}from'@/app/studio/_components/containers/agentChatStopRunActions';
    import{createAgentChatAdmissionCancelLatch}from'@/app/studio/_components/containers/agentChatRunReceipts';
    const scope = {workspaceId:"project",conversationId:"chat",conversationKey:"project:chat"};
    const turn = {runId:"run_t05_turn",status:"running_external_agent"};
    let visibleNow = turn;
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
    window.__stopSettled=()=>!admissionCancelLatchRef.current.inFlight(scope.conversationKey,turn.runId);
    function App(){
      // The turn is already running (PARTIAL shown, the 45 s command in progress): Stop holds Send's place.
      const [state,setState]=React.useState({draft:''}),ref=React.useRef(null);
      const {handleStopAgentRun,stopFeedbackRunId}=useAgentChatStopRunActions({
        captureGoalScope:()=>scope,isGoalScopeCurrent:()=>true,getActiveRunContext:()=>scope,
        input:{setError:noop},activeStudioRunRegistry:{getServerRunId:()=>null,getController:()=>null,abort:noop},
        activeConversationKey:scope.conversationKey,desktopAgentProjection:turn,readDesktopAgentProjection:()=>visibleNow,
        setDesktopAgentProjection:noop,dispatchChatActionForConversation:noop,router:{refresh:noop},
        admissionCancelLatchRef,
      });
      // The person types the follow-up: Send takes Stop's place while the turn keeps running.
      window.__type=()=>flushSync(()=>setState({draft:'QUEUED-2: reply with the single word ECHO-2.'}));
      // Ctrl+Enter queues it: the box empties, the SAME run keeps going, Stop comes back in the same place.
      window.__queue=()=>flushSync(()=>setState({draft:''}));
      return <TooltipProvider><AgentChatStopPresentation stop={handleStopAgentRun} feedbackRunId={stopFeedbackRunId}>
        <form style={{padding:24,width:640}} onSubmit={event=>event.preventDefault()}>
        <CodevalancheStudioComposerEditorRow input={{selectedWorkspace:{id:'project'},agentPrompt:state.draft,onChangeAgentPrompt:noop,chatInputRef:ref,isRunningAgent:true,isSubmittingPrompt:false,onStopAgentRun:()=>handleStopAgentRun(),followUpCapability:{effectiveBehavior:'steer',steerSupported:true}}}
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
  const settle = async () => { await page.clock.runFor(50); await page.evaluate(() => new Promise(r => setTimeout(r, 0))).catch(() => undefined) }

  // A press while the previous Stop is still being answered joins that request (one /cancel per run in flight,
  // agentChatStopRunActions.ts), so "one /cancel per press" holds only once the previous one has settled.
  const previousStopSettled = () => page.waitForFunction(() => (window as any).__stopSettled())

  await stop.waitFor()
  const box = (await stop.boundingBox())!
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]

  // t05-stop-2/3: type, Ctrl+Enter, Stop is back; the press lands ~340 ms later (measured on the probe's frames).
  await page.evaluate(() => (window as any).__type())
  await send.waitFor()
  await page.evaluate(() => (window as any).__queue())
  await stop.waitFor()
  await page.clock.runFor(340)
  await page.mouse.click(x, y)
  await settle()
  await page.waitForFunction(() => (window as any).__cancels.length > 0, undefined, { timeout: 5_000 }).catch(() => undefined)
  const fast = await cancels()
  console.log(`press 340 ms after the queue: cancels=${JSON.stringify(fast)}`)
  assert.deepEqual(fast, ["run_t05_turn"], "the press 340 ms after Ctrl+Enter cancels the running turn, exactly once (t05-stop-2/3)")

  // A press with no time at all after Stop came back stops too.
  await previousStopSettled()
  await page.evaluate(() => (window as any).__type())
  await send.waitFor()
  await page.evaluate(() => (window as any).__queue())
  await stop.waitFor()
  await page.mouse.click(x, y)
  await page.waitForFunction(() => (window as any).__cancels.length > 1, undefined, { timeout: 5_000 }).catch(() => undefined)
  const instant = await cancels()
  console.log(`press 0 ms after the queue: cancels=${JSON.stringify(instant)}`)
  assert.deepEqual(instant, ["run_t05_turn", "run_t05_turn"], "a press the moment Stop is back cancels once more, one /cancel per press")

  // t05-stop-1: the same press ~1 s after Stop came back reaches the running run, exactly once.
  await previousStopSettled()
  await page.evaluate(() => (window as any).__type())
  await send.waitFor()
  await page.evaluate(() => (window as any).__queue())
  await stop.waitFor()
  await page.clock.runFor(1050)
  await page.mouse.click(x, y)
  await page.waitForFunction(() => (window as any).__cancels.length > 2, undefined, { timeout: 5_000 }).catch(() => undefined)
  const late = await cancels()
  console.log(`press 1050 ms after the queue: cancels=${JSON.stringify(late)}`)
  assert.deepEqual(late, ["run_t05_turn", "run_t05_turn", "run_t05_turn"], "a later press cancels too, one /cancel per press")

  assert.deepEqual(errors.filter(error => !error.includes("/api/codevalanche-desktop/settings")), [])
})
