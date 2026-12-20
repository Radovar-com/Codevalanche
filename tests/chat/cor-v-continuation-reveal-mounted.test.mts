/**
 * Execuție 36, COR-V (5 Dec 2026): "See what followed" whose destination is not
 * mounted (outside the transcript's rendered window) first opens the window to
 * it, then lands exactly on its first row. Before, the click only scrolled to a
 * row that was already mounted, and otherwise did nothing.
 *
 * Real projection (A and B sent before the agent's first character, only B
 * acknowledged), real resolver, real transcript window and reveal request, in
 * Chromium; the row on screen is identified by its `data-message-id`.
 */
import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCodevalancheChromiumBundle,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

const ENTRY = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import { projectCodevalancheStudioConversationTurns } from "@/app/studio/_components/containers/codevalancheStudioConversationProjection.ts";
  import { resolveCodevalancheStudioSteerContinuations } from "@/app/studio/_components/containers/codevalancheStudioSteerContinuation.ts";
  import { useCodevalancheTranscriptWindow } from "@/app/studio/_components/transcript/useCodevalancheTranscriptWindow.ts";
  import { splitCodevalancheTranscriptTurns } from "@/app/studio/_components/transcript/visibleWindow.ts";
  import { buildScopedTranscriptAnchorId } from "@/app/studio/_components/transcript/markerResolution.ts";
  import { revealCodevalancheStudioSteerContinuation } from "@/app/studio/_components/transcript/revealSteerContinuation.ts";

  const RUN = "run_cor_v";
  const A = "desktop-run-steer:" + RUN + ":mA";
  const B = "desktop-run-steer:" + RUN + ":mB";
  const SURFACE = "cor-v-surface";
  const CONVERSATION = "conversation-cor-v";
  const at = (second) => new Date(Date.UTC(2026, 11, 5, 10, 0, second)).toISOString();
  const server = [
    { id: "message:desktop-run-user:" + RUN, kind: "user", title: "Prompt", body: "Fă raportul", createdAt: at(0), relatedId: RUN, status: "neutral" },
    { id: "message:" + A, kind: "user", title: "Prompt", body: "Mesajul A", createdAt: at(1), relatedId: null, status: "neutral" },
    { id: "message:" + B, kind: "user", title: "Prompt", body: "Mesajul B", createdAt: at(2), relatedId: null, status: "neutral" },
    { id: "message:desktop-run-assistant:" + RUN, kind: "agent", title: "Codex", body: "Răspuns pentru B", createdAt: at(3), relatedId: RUN, status: "success", steerSegments: [{ steerMessageId: B, at: 0 }] },
  ];
  // Enough later conversation that the window (newest turns only) leaves B's continuation unmounted.
  for (let index = 0; index < 100; index++) {
    server.push({ id: "message:later-" + index, kind: index % 2 ? "agent" : "user", title: "Later", body: "Later " + index, createdAt: at(10 + index), relatedId: null, status: "neutral" });
  }
  const turns = projectCodevalancheStudioConversationTurns({ serverEntries: server, localEntries: [] });
  const targets = resolveCodevalancheStudioSteerContinuations(turns);
  const ids = turns.map((turn) => turn.steerSegment ? turn.id : turn.serverEntry?.id ?? turn.localEntry?.id ?? null);

  function App() {
    const transcriptWindow = useCodevalancheTranscriptWindow({ conversationKey: CONVERSATION, totalTurns: turns.length, turnMessageIds: ids });
    const { rendered } = splitCodevalancheTranscriptTurns(turns, transcriptWindow.window);
    return <>
      <button id="see-what-followed" onClick={() => revealCodevalancheStudioSteerContinuation({
        root: document, surfaceId: SURFACE, conversationKey: CONVERSATION, targetId: targets.get("message:" + B),
      })}>See what followed</button>
      <div id="scroll" style={{ height: 300, overflowY: "auto", overflowAnchor: "none" }}>
        {rendered.map((turn) => {
          const id = ids[turns.indexOf(turn)] ?? turn.id;
          return <article key={id} id={buildScopedTranscriptAnchorId(SURFACE, id)} data-message-id={id} style={{ height: 100 }}>{turn.body}</article>;
        })}
      </div>
    </>;
  }
  flushSync(() => createRoot(document.getElementById("root")).render(<App />));
  globalThis.__state = () => ({
    targetOfA: targets.get("message:" + A) ?? null,
    targetOfB: targets.get("message:" + B) ?? null,
    mounted: [...document.querySelectorAll("article")].map((node) => node.dataset.messageId),
  });
  globalThis.__ready = true;
`

const nextFrames = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))

test("COR-V: a click from B with its continuation outside the mounted window loads it and shows exactly its first row", async (t) => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ entry: ENTRY }))
  const before = await page.evaluate(() => (globalThis as any).__state())
  assert.equal(before.targetOfA, null, "A was never taken over: no link")
  assert.equal(before.targetOfB, "message:desktop-run-assistant:run_cor_v")
  assert.equal(before.mounted.includes(before.targetOfB), false, "the destination starts outside the mounted window")

  await page.locator("#see-what-followed").click()
  // Give the window time to open and the row time to land (a few frames); the verdict is what is on screen after.
  await page.waitForFunction((id) => document.querySelector(`[data-message-id="${id}"]`), before.targetOfB, { timeout: 2_000 }).catch(() => {})
  for (let index = 0; index < 5; index++) await page.evaluate(nextFrames)

  const landed = await page.evaluate(() => {
    const scroll = document.getElementById("scroll")!
    const top = scroll.getBoundingClientRect().top
    const onTop = [...scroll.querySelectorAll("article")].find((node) => Math.abs(node.getBoundingClientRect().top - top) <= 1)
    return {
      marked: (document.querySelector("[data-continuation-landed]") as HTMLElement | null)?.dataset.messageId ?? null,
      onTop: onTop?.dataset.messageId ?? null,
      body: onTop?.textContent ?? null,
    }
  })
  assert.equal(landed.onTop, before.targetOfB, "the row at the top of the transcript is the start of B's continuation")
  assert.equal(landed.body, "Răspuns pentru B")
  assert.equal(landed.marked, before.targetOfB, "the probe's marker sits on that same row")
  assert.deepEqual(errors, [])
})
