import assert from "node:assert/strict"
import test from "node:test"
import type { Page } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "./_helpers/codevalancheChromiumComponentBundle.mts"

/**
 * Lot D — D3, Q75 (installed 0.2.7820, 25 Sep 2026): the first turn of a
 * conversation started from "New task" (Codex and DeepSeek alike) ended in the
 * live view without "Worked for … · N steps"; leaving and re-entering the
 * conversation showed it.
 *
 * "Worked for" needs the run in the conversation's run history
 * (`resolveCodevalancheStudioLocalAssistantRun`). The run's lifecycle keeps the
 * `refreshDesktopAgentRunHistory` of the render that STARTED it -- for a first
 * turn, the New task page's render. By the time the run ended the page had
 * moved to the conversation it created, that render's history scope was no
 * longer the current one, and the refresh returned before reading anything.
 * Re-entering the conversation re-read the history (the open effect), hence
 * "shows them after re-entering".
 *
 * Mounted in Chromium with the REAL `useCodevalancheDesktopAgentRunActions`
 * and the real modules it imports; only the history read is stood in for.
 */

declare global {
  var q75: {
    capture: () => void
    callCaptured: () => void
    callCurrent: () => void
    conversation: (value: string) => void
    identity: (value: string) => void
    answer: (index: number, runs: Array<{ runId: string; durationMs: number | null; status: string }>) => void
    read: () => { reads: number; history: Array<{ runId: string; durationMs: number | null }>; conversation: string }
  }
  var q75Reads: Array<(value: unknown) => void>
}

async function mount(t: Parameters<typeof openCodevalancheChromiumBundle>[0]): Promise<Page> {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/agent/codevalancheAgentStudioClient": "exports.fetchCodevalancheAgentStudioRunHistory=()=>new Promise(resolve=>globalThis.q75Reads.push(resolve));",
    },
    entry: `
    import React, { useState, useRef } from "react";
    import { createRoot } from "react-dom/client";
    import { useCodevalancheDesktopAgentRunActions } from "@/app/studio/_components/containers/useCodevalancheDesktopAgentRunActions";
    globalThis.q75Reads=[];
    function App(){
      const [conversation,setConversation]=useState('draft');
      const [identity,setIdentity]=useState('account-A');
      const conversationKey='workspace:'+conversation;
      const actions=useCodevalancheDesktopAgentRunActions({
        workspace:{id:'workspace',rootDir:'C:/fixture'},conversationId:conversation,conversationKey,modelAuthorityIdentity:identity,
        setError:()=>{},setStudioFeedbackToast:()=>{},getActiveConversationKey:()=>conversationKey,
        dispatchChatActionForConversation:()=>{},getConversationChatState:()=>({runningElapsedMs:0}),
      });
      // What a run's lifecycle holds: the function of the render that started it.
      const captured=useRef(null);
      globalThis.q75={
        capture:()=>{captured.current=actions.refreshDesktopAgentRunHistory},
        callCaptured:()=>{void captured.current()},
        callCurrent:()=>{void actions.refreshDesktopAgentRunHistory()},
        conversation:setConversation,
        identity:setIdentity,
        answer:(index,runs)=>q75Reads[index]({ok:true,runs}),
        read:()=>({reads:q75Reads.length,history:actions.desktopAgentRunHistory,conversation}),
      };
      return React.createElement('div',null,actions.desktopAgentRunHistory.map(run=>run.runId+':'+run.durationMs).join(','));
    }
    createRoot(document.getElementById('root')).render(React.createElement(App));
    globalThis.__ready = true;
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle)
  t.after(() => assert.deepEqual(errors, []))
  await page.waitForFunction(() => Boolean(globalThis.q75))
  return page
}

const nextFrame = (page: Page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))

test("Q75: a run started on the New task page re-reads the history of the conversation it created when it ends", async (t) => {
  const page = await mount(t)
  // The first turn starts on the New task page: its lifecycle keeps this render's function.
  await page.evaluate(() => globalThis.q75.capture())
  // The page moves to the conversation the turn created.
  await page.evaluate(() => globalThis.q75.conversation("conversation-1"))
  await page.waitForFunction(() => globalThis.q75.read().conversation === "conversation-1")
  // The run ends: the lifecycle asks for the history with the function it kept.
  await page.evaluate(() => globalThis.q75.callCaptured())
  await nextFrame(page)
  assert.equal((await page.evaluate(() => globalThis.q75.read())).reads, 1, "the end of the run re-reads the history")
  await page.evaluate(() => globalThis.q75.answer(0, [{ runId: "run_1", durationMs: 47_000, status: "finished" }]))
  await page.waitForFunction(() => globalThis.q75.read().history[0]?.durationMs === 47_000)
  const view = await page.evaluate(() => globalThis.q75.read())
  assert.deepEqual(view.history.map((run) => [run.runId, run.durationMs]), [["run_1", 47_000]],
    "the conversation on screen has the finished run, so its turn shows 'Worked for 47s'")
})

test("Q75: the history read still answers only the conversation and account it was asked for", async (t) => {
  const page = await mount(t)
  await page.evaluate(() => globalThis.q75.conversation("conversation-1"))
  await page.waitForFunction(() => globalThis.q75.read().conversation === "conversation-1")
  await page.evaluate(() => globalThis.q75.callCurrent())
  // Another account signs in while the read is out: its answer must not land.
  await page.evaluate(() => globalThis.q75.identity("account-B"))
  await nextFrame(page)
  await page.evaluate(() => globalThis.q75.answer(0, [{ runId: "run_other_account", durationMs: 5_000, status: "finished" }]))
  await nextFrame(page)
  assert.deepEqual((await page.evaluate(() => globalThis.q75.read())).history, [])
})
