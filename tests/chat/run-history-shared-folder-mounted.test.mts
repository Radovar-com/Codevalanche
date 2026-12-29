import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// "New project" on a folder that is already a project makes a second project there. The engine lists runs by
// folder, so each project's list also names the other one's runs. That is a whole list, not a damaged one.
test("two projects on one folder: the history shows this project's runs and no error", async t => {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/agent/codevalancheAgentStudioClient": "exports.fetchCodevalancheAgentStudioRunHistory=async()=>globalThis.answer;",
    },
    entry: `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { useCodevalancheDesktopAgentRunActions } from "@/app/studio/_components/containers/useCodevalancheDesktopAgentRunActions";
    globalThis.toasts=[];
    function App(){
      const actions=useCodevalancheDesktopAgentRunActions({
        workspace:{id:'mine',rootDir:'C:/fixture'},conversationId:'c',conversationKey:'mine:c',modelAuthorityIdentity:'account',
        setError:()=>{},setStudioFeedbackToast:toast=>globalThis.toasts.push(toast),getActiveConversationKey:()=>'mine:c',
        dispatchChatActionForConversation:()=>{},getConversationChatState:()=>({runningElapsedMs:0}),
      });
      globalThis.read=async runs=>{globalThis.answer={ok:true,runs};await actions.refreshDesktopAgentRunHistory()};
      return React.createElement('div',{id:'runs'},actions.desktopAgentRunHistory.map(run=>run.runId).join(','));
    }
    createRoot(document.getElementById('root')).render(React.createElement(App));
    globalThis.__ready = true;
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle)
  // No server answers here; the language settings read is not what this test is about.
  t.after(() => assert.deepEqual(errors.filter(error => !error.includes("/api/codevalanche-desktop/settings")), []))
  await page.waitForFunction(() => "read" in globalThis)
  const read = async (...rows: Array<{ runId: string; workspaceId?: string; workspaceRoot?: string }>) => {
    await page.evaluate(async runs => { await (globalThis as unknown as { read: (runs: unknown) => Promise<void> }).read(runs) },
      rows.map(row => ({ workspaceRoot: "C:/fixture", conversationId: "c", lastSeq: 1, lastTs: "", ...row })))
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    return { runs: await page.textContent("#runs"), toasts: await page.evaluate(() => (globalThis as unknown as { toasts: unknown[] }).toasts.length) }
  }
  assert.deepEqual(await read({ runId: "first", workspaceId: "mine" }, { runId: "neighbour", workspaceId: "other" }), { runs: "first", toasts: 0 })
  // The list is whole, so a run it no longer names is gone from the screen too.
  assert.deepEqual(await read({ runId: "second", workspaceId: "mine" }, { runId: "neighbour", workspaceId: "other" }), { runs: "second", toasts: 0 })
  // A row from another folder still means the list cannot be trusted.
  assert.deepEqual(await read({ runId: "third", workspaceId: "mine", workspaceRoot: "C:/elsewhere" }), { runs: "second", toasts: 1 })
})
