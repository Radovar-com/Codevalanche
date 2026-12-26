import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

// F01: a box in a project says whom it writes to, also while the agent works; a conversation outside the team is as it was.
test("the Coordinator's box, an agent's and a plain one, idle and running, in a narrow pane", async t => {
  const { page } = await mountMotionRegression(t, { entry: `
    import React from 'react';import{createRoot}from'react-dom/client';import{TooltipProvider}from'@/components/ui/tooltip';
    import{CodevalancheStudioComposerEditorRow as Row}from'@/app/studio/_components/CodevalancheStudioComposerEditorRow';
    import{CodevalancheStudioCoordinatorContext as Context}from'@/app/studio/_components/codevalancheStudioCoordinatorContext';
    window.fetch=async()=>Response.json({ok:true,settings:{}});const noop=()=>{};
    function Box({id,running,fresh=false}){const ref=React.useRef(null);return <form data-testid={id+(running?'-running':'')+(fresh?'-new':'')}><Row voiceModeOwnerId={id} input={{selectedWorkspace:{id:'w1'},conversationId:id,agentPrompt:'',onChangeAgentPrompt:noop,chatInputRef:ref,isRunningAgent:running,isSubmittingPrompt:false,onStopAgentRun:noop,pendingAttachments:[],followUpCapability:{effectiveBehavior:'queue',steerSupported:true}}}
      canQueuePrompt={false} canSubmitPrompt={false} composerReadOnlyReason={null} composerTextareaDisabled={false} followUpNotice={null} isNewConversationDraft={fresh} slashCommandMenuOpen={false} slashMenuCommands={[]}
      handleComposerKeyDown={noop} handlePasteAttachment={noop} setSlashCommandTriggerFromTextarea={noop} syncAgentPromptFromTextarea={noop}/></form>}
    createRoot(document.getElementById('root')).render(<TooltipProvider><Context.Provider value={{workspaceId:'w1',conversationId:'coord',overview:{tasks:[{assignmentId:'a',conversationId:'chat-a',title:'Linux check'}]}}}>
      <div style={{width:380}}>{['coord','chat-a','chat-plain'].flatMap(id=>[<Box key={id} id={id} running={false}/>,<Box key={id+'r'} id={id} running/>])}<Box id="coord" fresh running={false}/></div></Context.Provider></TooltipProvider>);window.__ready=true;` }, { viewport: { width: 420, height: 1200 } })
  await page.getByTestId("coord-new").waitFor()
  const boxes = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll<HTMLElement>("form")].map(form => {
    const box = form.querySelector<HTMLTextAreaElement>("textarea")!
    return [form.dataset.testid!, { label: box.getAttribute("aria-label"), placeholder: box.getAttribute("placeholder"), height: Math.round(box.getBoundingClientRect().height) }]
  })))
  const running = "Write a message to run next. Ctrl+Enter sends it to the agent now."
  assert.equal(boxes["coord"]!.placeholder, "Write to the Coordinator…")
  assert.equal(boxes["coord"]!.label, "Write to the Coordinator…")
  assert.equal(boxes["chat-a"]!.placeholder, "Reply in Linux check…")
  assert.equal(boxes["chat-a"]!.label, "Reply in Linux check…")
  assert.equal(boxes["chat-a-running"]!.placeholder, `Reply in Linux check… ${running}`)
  assert.equal(boxes["coord-running"]!.placeholder, `Write to the Coordinator… ${running}`)
  assert.equal(boxes["chat-plain-running"]!.placeholder, running)
  for (const id of ["chat-plain", "coord-new"]) assert.doesNotMatch(`${boxes[id]!.placeholder} ${boxes[id]!.label}`, /Coordinator|Reply in/u, id)
  assert.equal(boxes["chat-plain"]!.label, boxes["coord-new"]!.label)
  for (const id of ["coord-running", "chat-a-running"]) assert.equal(boxes[id]!.height, boxes["chat-plain-running"]!.height, "the box keeps its height")
})
