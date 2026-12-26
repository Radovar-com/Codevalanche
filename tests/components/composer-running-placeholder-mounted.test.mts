import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

test("running composer follows live Queue/Steer capability changes without losing its draft or Send", async t => {
  const { page, errors } = await mountMotionRegression(t, { entry: `
    import React from 'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';
    import{TooltipProvider}from'@/components/ui/tooltip';
    import{CodevalancheStudioComposerEditorRow}from'@/app/studio/_components/CodevalancheStudioComposerEditorRowView';
    window.fetch=async()=>Response.json({ok:true,settings:{}});
    function App(){const[draft,setDraft]=React.useState(''),[mode,setMode]=React.useState('queue'),ref=React.useRef(null);const noop=()=>{};
      window.__setMode=value=>flushSync(()=>setMode(value));return <TooltipProvider><form style={{padding:24}} onSubmit={event=>event.preventDefault()}>
      <CodevalancheStudioComposerEditorRow input={{selectedWorkspace:{id:'project'},agentPrompt:draft,onChangeAgentPrompt:setDraft,chatInputRef:ref,isRunningAgent:true,isSubmittingPrompt:false,onStopAgentRun:noop,followUpCapability:{effectiveBehavior:mode,steerSupported:true}}}
      canQueuePrompt canSubmitPrompt composerReadOnlyReason={null} composerTextareaDisabled={false} followUpNotice={null} isNewConversationDraft={false} slashCommandMenuOpen={false} slashMenuCommands={[]}
      handleComposerKeyDown={noop} handlePasteAttachment={noop} setSlashCommandTriggerFromTextarea={noop} syncAgentPromptFromTextarea={noop}/></form></TooltipProvider>}
    createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;` }, { viewport: { width: 800, height: 650 } })
  const textbox = page.getByRole("textbox")
  await textbox.waitFor()
  // Drumul zilei (28 Nov 2026): the box also names the other send key for this one message.
  const QUEUED = "Write a message to run next. Ctrl+Enter sends it to the agent now."
  const STEERING = "Write anytime. The agent reads it at the next step. Ctrl+Enter queues it instead."
  assert.equal(await textbox.getAttribute("placeholder"), QUEUED)
  await textbox.fill("Keep the ongoing work and this new requirement")
  for (const mode of ["steer", "queue", "steer"]) {
    await page.evaluate(mode => (window as any).__setMode(mode), mode)
    assert.equal(await textbox.getAttribute("placeholder"), mode === "steer" ? STEERING : QUEUED)
    assert.equal(await textbox.inputValue(), "Keep the ongoing work and this new requirement")
    assert.equal(await page.getByRole("button", { name: "Send message", exact: true }).count(), 1)
    // Maintainer, 14 Nov 2026: one button, like Claude -- with a draft it is Send alone (Escape still stops).
    assert.equal(await page.getByRole("button", { name: "Stop generating", exact: true }).count(), 0)
  }
  assert.deepEqual(errors.filter(error => !error.includes("/api/codevalanche-desktop/settings")), [])
})

test("the Queue placeholder exists in every shipped locale, without falling back to English", async () => {
  const locales = ["en", "ro", "de", "es", "fr", "hi", "id", "it", "ja", "ko", "ptBR", "ru", "ta", "tr", "vi", "zhHans", "zhHant", "ar"]
  for (const locale of locales) {
    const module = await import(`../../lib/localization/bundles/${locale}Studio.ts`)
    const bundle = Object.values(module).find(value => value && typeof value === "object" && "studio.composer.placeholderWhileQueued" in value) as Record<string, string> | undefined
    assert.ok(bundle, locale)
    assert.ok(bundle["studio.composer.placeholderWhileQueued"]!.length > 5, locale)
    if (locale !== "en") assert.notEqual(bundle["studio.composer.placeholderWhileQueued"], "Write a message to run next.", locale)
  }
})
