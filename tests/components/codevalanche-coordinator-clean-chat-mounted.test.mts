import assert from "node:assert/strict"
import test from "node:test"
import path from "node:path"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

for (const width of [640, 1280, 1920]) {
  test(`coordinator chat keeps the answer and task links without duplicate plans/cards/approval previews/journal (${width}px)`, { timeout: 60_000 }, async t => {
    const { page, errors } = await mountMotionRegression(t, {
      stubsBySpec: { "next/navigation": "exports.useRouter=()=>({push(){},refresh(){}});exports.usePathname=()=>'/studio';exports.useSearchParams=()=>new URLSearchParams();",
        "mermaid": "exports.__esModule=true;exports.default={initialize(){},render(){throw Error('No diagrams')}};" },
      stubsByModule: {
        "lib/localization/codevalancheStudioLocalization": `${CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB}\ntranslator.has = key => key in COPY;`,
        "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection=()=> 'ltr';",
      },
      entry: `import React from 'react';import{createRoot}from'react-dom/client';
        import{TooltipProvider}from'@/components/ui/tooltip';
        import{CodevalancheStudioCoordinatorContext as Context}from'@/app/studio/_components/codevalancheStudioCoordinatorContext';
        import{ChatMessage}from'@/app/studio/_components/CodevalancheStudioChatTimeline';
        const noop=()=>{}, now=Date.now();window.__journalRequests=[];
        window.__journalActions=[];window.fetch=async(url,init)=>{const u=new URL(String(url),'http://127.0.0.1');
          if(u.pathname.endsWith('/agent-turns')){const action=init?.method==='POST'?JSON.parse(init.body):null;const run=action?.runId??u.searchParams.get('runId');window.__journalRequests.push(run);if(action)window.__journalActions.push(action);return Response.json({ok:true,needsRestore:run==='coordinator-restore'&&!action,turn:{id:run,status:action?.action==='undo'?'undone':'complete',createdAtMs:now,updatedAtMs:now,changes:run==='coordinator-run'?[]:[{path:'src/account.tsx',kind:'modified'}]}})}
          if(u.pathname.endsWith('/agent/running'))return Response.json({ok:true,serverNowMs:now,runs:[]});
          return Response.json({ok:false},{status:404})};
        const thread=(id,title)=>({threadId:id,conversationId:id,title,status:'waiting',group:'waiting',startedByRunId:'coordinator-run'});
        const task=(id,title)=>({assignmentId:id,threadId:id,conversationId:id,title,state:'waiting_on_you',activeAssignment:true,nativeWorking:false,
          instructions:'INTERNAL TASK PROMPT MUST NOT BE REPEATED',worktreePath:'C:/Shop/.creator-worktrees/projects-worker-private-id',attentionItems:[]});
        const surface={workspaceId:'w',workspaceName:'Shop',conversationId:'coord',overview:{threads:[thread('worker-a','A Manifest'),thread('worker-b','B Accounts')],tasks:[task('worker-a','A Manifest'),task('worker-b','B Accounts')]}};
        const props={role:'assistant',title:'Luna',createdAt:new Date(now).toISOString(),workspaceId:'w',workspaceRoot:'C:/Shop',changedPaths:[],changedFiles:[],changedFileDiffs:[],onCopy:noop,onToggleChangedFiles:noop};
        createRoot(document.getElementById('root')).render(<TooltipProvider><Context.Provider value={surface}><main style={{maxWidth:720,padding:16}}>
          <section data-case='coordinator'><ChatMessage {...props} id='coordinator-answer' conversationId='coord' visualProofRunId='coordinator-run' body='Both tasks were delegated. Their progress is in Tasks.'/></section>
          <section data-case='agent'><ChatMessage {...props} id='agent-answer' conversationId='worker-a' visualProofRunId='agent-run' body='The account component was updated.'/></section>
          <section data-case='coordinator-edits'><ChatMessage {...props} id='coordinator-edits-answer' conversationId='coord' visualProofRunId='coordinator-edits' body='The account view was updated.'/></section>
          <section data-case='coordinator-restore'><ChatMessage {...props} id='coordinator-restore-answer' conversationId='coord' visualProofRunId='coordinator-restore' body='The file change was interrupted.'/></section>
        </main></Context.Provider></TooltipProvider>);window.__ready=true;`,
    }, { viewport: { width, height: 900 }, theme: "dark", direction: "ltr", language: "en" })
    await page.getByText("Both tasks were delegated. Their progress is in Tasks.", { exact: true }).waitFor()
    const coordinator = page.locator('[data-case="coordinator"]')
    assert.equal(await coordinator.getByTestId("missions-started-threads").count(), 0)
    assert.equal(await coordinator.getByTestId("missions-plan").count(), 0)
    assert.equal(await coordinator.getByTestId("coordinator-attention").count(), 0)
    assert.equal(await coordinator.getByTestId("agent-turn-journal").count(), 0)
    assert.doesNotMatch(await coordinator.innerText(), /private-id|INTERNAL TASK PROMPT|Turn changes|Saved/)
    await page.locator('[data-case="agent"]').getByTestId("agent-turn-journal").waitFor()
    assert.equal(await page.evaluate(() => (window as any).__journalRequests.includes("agent-run")), true, "agent file changes retain their journal and undo")
    const edited = page.locator('[data-case="coordinator-edits"]')
    await edited.getByTestId("agent-turn-journal").waitFor({ timeout: 1500 })
    assert.doesNotMatch(await edited.innerText(), /Turn changes|Saved|Modified:/, "real coordinator edits keep only an actionable control")
    await edited.getByRole("button", { name: "Undo this turn’s changes", exact: true }).click()
    await edited.getByRole("button", { name: "Redo", exact: true }).waitFor({ timeout: 1500 })
    // The Undo a crash cut off is taken to its end as the conversation opens; the other one is the person's click.
    assert.deepEqual(await page.evaluate(() => (window as any).__journalActions), [{ runId: "coordinator-restore", action: "restore" }, { runId: "coordinator-edits", action: "undo" }])
    assert.equal(await page.locator('[data-case="coordinator-restore"]').getByRole("button", { name: /Restore/ }).count(), 0, "a finished restore asks for nothing more")
    assert.deepEqual(errors, [])
    if (process.env.CODEVALANCHE_USAGE_CAPTURE_DIR) await page.screenshot({ path: path.join(process.env.CODEVALANCHE_USAGE_CAPTURE_DIR, `coordinator-clean-chat-${width}.png`) })
  })
}
