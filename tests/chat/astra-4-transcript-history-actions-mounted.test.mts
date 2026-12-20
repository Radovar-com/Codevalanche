import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCodevalancheChromiumBundle,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

const WINDOW_ENTRY = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import { useCodevalancheTranscriptWindow } from "@/app/studio/_components/transcript/useCodevalancheTranscriptWindow.ts";

  let requested = 0;
  function App() {
    const transcript = useCodevalancheTranscriptWindow({
      conversationKey: "long-conversation",
      totalTurns: 120,
      hasUnreadHistory: true,
      onRevealUnreadHistory: () => { requested += 1; },
    });
    globalThis.__snapshot = () => ({ requested, renderedCount: transcript.window.renderedCount });
    return <button id="show-all" onClick={transcript.showAll}>Show whole conversation</button>;
  }
  flushSync(() => createRoot(document.getElementById("root")).render(<App />));
  globalThis.__ready = true;
`

test("show whole conversation requests unread pages as well as opening loaded turns", async (t) => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ entry: WINDOW_ENTRY }))
  await page.locator("#show-all").click()
  const snapshot = await page.evaluate(() => (globalThis as any).__snapshot())
  assert.equal(snapshot.renderedCount, 120)
  assert.equal(snapshot.requested, 1, "the unread part belongs to the whole conversation too")
  assert.deepEqual(errors, [])
})

test("find asks for unread history once per keyboard action", async (t) => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ entry: WINDOW_ENTRY }))
  await page.keyboard.press("Control+f")
  const snapshot = await page.evaluate(() => (globalThis as any).__snapshot())
  assert.equal(snapshot.renderedCount, 120)
  assert.equal(snapshot.requested, 1)
  assert.deepEqual(errors, [])
})

const SCROLL_ENTRY = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import { useAgentChatScrollController } from "@/app/studio/_components/containers/useAgentChatScrollController.ts";
  import { buildScopedTranscriptAnchorId, DEFAULT_TRANSCRIPT_SURFACE_ID } from "@/app/studio/_components/transcript/markerResolution.ts";

  let conversationId = "conversation-a";
  let first = 0;
  let count = 120;
  let pendingPromptId = null;
  const root = createRoot(document.getElementById("root"));
  function App() {
    const ids = Array.from({ length: count }, (_, index) => conversationId + "-message-" + (first + index));
    if (pendingPromptId) ids.push("agent-loop-user-" + pendingPromptId);
    const controller = useAgentChatScrollController({
      workspaceId: "workspace", conversationId,
      conversationEntryCount: ids.length, transcriptMessageIds: ids,
      latestRunId: null, pendingPromptId, pendingPromptCreatedAt: pendingPromptId ? "2026-10-25T00:00:00Z" : null,
      streamingContentLength: 0, noticeCount: 0, isRunningAgent: false,
      onRequestOlderHistory: () => {}, dispatch: () => {},
    });
    return <>
      <button id="latest" onClick={() => controller.scrollChatToBottom()}>Latest</button>
      <button id="send" onClick={() => {
        controller.primeSubmittedTurnAutoFollow();
        pendingPromptId = "prompt-next";
        flushSync(() => root.render(<App />));
      }}>Send</button>
      <div id="scroll" ref={controller.chatScrollRef} onScroll={controller.handleChatScroll}
        style={{ height: 300, overflowY: "auto", overflowAnchor: "none" }}>
        <div data-testid="codevalanche-deferred-chat-transcript" data-conversation-key={conversationId}>
          {ids.map(id => <article key={id} id={buildScopedTranscriptAnchorId(DEFAULT_TRANSCRIPT_SURFACE_ID, id)}
            data-testid={id.startsWith("agent-loop-user-") ? "studio-chat-message-user" : "studio-chat-message-assistant"} data-message-id={id}
            style={{ height: 100 }}>{id}</article>)}
        </div>
      </div>
    </>;
  }
  globalThis.__show = (id, nextFirst, nextCount) => {
    conversationId = id; first = nextFirst; count = nextCount;
    flushSync(() => root.render(<App />));
  };
  flushSync(() => root.render(<App />));
  globalThis.__ready = true;
`

test("jumping to latest cancels a saved-position restore waiting for older history", async (t) => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ entry: SCROLL_ENTRY }))
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await page.locator("#scroll").evaluate(node => { node.scrollTop = 1000; node.dispatchEvent(new Event("scroll")) })
  await page.evaluate(() => (globalThis as any).__show("conversation-b", 0, 10))
  await page.evaluate(() => (globalThis as any).__show("conversation-a", 80, 40))
  assert.match(await page.locator("#scroll").getAttribute("data-transcript-restore") ?? "", /^wait-for-history:/)
  await page.locator("#latest").click()
  await page.evaluate(() => (globalThis as any).__show("conversation-a", 0, 120))
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const distanceFromBottom = await page.locator("#scroll").evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)
  assert.ok(distanceFromBottom <= 1, `Latest must stay at the end after older history arrives; distance was ${distanceFromBottom}`)
  assert.deepEqual(errors, [])
})

test("sending a new turn cancels a saved-position restore waiting for older history", async (t) => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ entry: SCROLL_ENTRY }))
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await page.locator("#scroll").evaluate(node => { node.scrollTop = 1000; node.dispatchEvent(new Event("scroll")) })
  await page.evaluate(() => (globalThis as any).__show("conversation-b", 0, 10))
  await page.evaluate(() => (globalThis as any).__show("conversation-a", 80, 40))
  assert.match(await page.locator("#scroll").getAttribute("data-transcript-restore") ?? "", /^wait-for-history:/)
  await page.locator("#send").click()
  await page.evaluate(() => (globalThis as any).__show("conversation-a", 0, 120))
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const distanceFromBottom = await page.locator("#scroll").evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)
  assert.ok(distanceFromBottom <= 1, `a new turn must keep following after older history arrives; distance was ${distanceFromBottom}`)
  assert.deepEqual(errors, [])
})
