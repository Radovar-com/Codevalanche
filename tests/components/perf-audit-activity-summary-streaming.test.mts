/**
 * Audit de performanță (7 nov 2026): rezumatul de activitate în timp ce un
 * agent transmite.
 *
 * `CodevalancheStudioPinnedActivitySummary` este montat mereu în antetul
 * chatului. Hookul lui de conversație era abonat la pașii fiecărei rulări și
 * cu panoul ÎNCHIS: la fiecare notificare a store-ului (150 ms cât rularea
 * transmite) se re-randa tot rezumatul și se re-scana textul fiecărui răspuns
 * după linkuri de PR. Cu panoul DESCHIS, citirea subagenților depindea de
 * aceeași versiune, deci pleca o cerere `?subagents=summary` la fiecare
 * notificare. Testul montează hookul real, transmite 20 de pași reali Codex
 * la 150 ms și numără randările (închis) și cererile (deschis), cu sursele din
 * BASE și cu cele actuale.
 */
import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { projectCodevalancheHarnessSemanticEvent } from "../../lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts"
import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

const BASE = "549274aaf500bbe38cfa764b05c57fb43f9f4426"
const STEPS = 20
const PROJECT = "C:\\fixture\\perf"

function liveRun(runId: string): CodevalancheAgentEvent[] {
  let seq = 0
  const event = (kind: string, payload: unknown) => ({ v: 1, runId, seq: ++seq, ts: new Date(Date.parse("2026-11-07T20:00:00.000Z") + seq * 1000).toISOString(), kind, payloadV: 1, payload }) as CodevalancheAgentEvent
  const events = [event("run.started", { actor: { id: "u", kind: "local_user" }, workspace: { id: "w1", rootRef: `local:${PROJECT}` } })]
  for (let index = 0; index < STEPS; index += 1) {
    events.push(event("evidence.added", {
      toolCallId: "tc", capabilityId: "external_agent.run", providerId: "external-agent", kind: "stream_json",
      content: JSON.stringify(projectCodevalancheHarnessSemanticEvent({ harnessId: "codex", raw: { type: "item/completed", threadId: "t", turnId: "u",
        item: { type: "commandExecution", id: `c${index}`, command: `npm run step-${index}`, cwd: PROJECT, status: "completed", commandActions: [], aggregatedOutput: "ok\n", exitCode: 0, durationMs: 10 } } })),
    }))
  }
  return events
}

const ENTRY = `
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { useCodevalancheStudioActivityConversation } from "@/app/studio/_components/CodevalancheStudioActivityConversationSections";
import { acceptCodevalancheAgentRunStepsLiveEvent } from "@/app/studio/_components/codevalancheAgentRunStepsStore";

const stats = { renders: 0, subagentReads: 0, otherReads: 0 };
window.__stats = stats;
window.fetch = async (url) => {
  const text = String(url);
  if (text.includes("subagents=summary")) { stats.subagentReads += 1; return Response.json({ ok: true, subagents: [] }); }
  stats.otherReads += 1;
  return Response.json({ ok: true, runId: "run_live", steps: null });
};
const entries = Array.from({ length: 40 }, (_, index) => ({ id: "m" + index, kind: index % 2 ? "agent" : "user", relatedId: null, body: "Message " + index + " with a link https://github.com/acme/app/pull/" + (index + 1) + " and more words. ".repeat(20) }));
let setOpen = () => {};
function Summary() {
  stats.renders += 1;
  const [open, set] = React.useState(${"${OPEN}"});
  setOpen = set;
  useCodevalancheStudioActivityConversation({ workspaceId: "w1", conversationId: "c1", open, entries, repository: "acme/app" });
  return null;
}
window.__accept = (event) => acceptCodevalancheAgentRunStepsLiveEvent({ conversationKey: "w1:c1", event, workspaceRoot: ${JSON.stringify(PROJECT)} });
flushSync(() => createRoot(document.getElementById("root")).render(React.createElement(Summary)));
window.__ready = true;
`

async function stream(t: test.TestContext, open: boolean, sourceRevision?: string) {
  const bundle = await buildCodevalancheChromiumBundle({
    entry: ENTRY.replace("${OPEN}", String(open)),
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    ...(sourceRevision ? { sourceRevision } : {}),
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle)
  const [started, ...steps] = liveRun("run_live")
  await page.evaluate((event) => (globalThis as unknown as { __accept: (event: unknown) => void }).__accept(event), started as unknown)
  await page.waitForTimeout(300)
  const result = await page.evaluate(async (events: unknown[]) => {
    const window_ = globalThis as unknown as { __stats: { renders: number; subagentReads: number }; __accept: (event: unknown) => void }
    const before = { ...window_.__stats }
    for (const event of events) {
      window_.__accept(event)
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
    return { renders: window_.__stats.renders - before.renders, subagentReads: window_.__stats.subagentReads - before.subagentReads }
  }, steps as unknown[])
  assert.deepEqual(errors, [])
  return result
}

test("cu panoul închis, un agent care transmite nu mai re-randează rezumatul", async (t) => {
  const before = await stream(t, false, BASE)
  const after = await stream(t, false)
  console.log(`PERF activity_closed_renders_${STEPS}_steps before=${before.renders} after=${after.renders}`)
  assert.ok(before.renders >= STEPS * 0.8, `baza trebuia să re-randeze la fiecare pas, a re-randat de ${before.renders} ori`)
  assert.ok(after.renders <= 1, `cu panoul închis rămân ${after.renders} randări`)
})

test("cu panoul deschis, subagenții unei rulări live se citesc cel mult o dată la 2 s", async (t) => {
  const before = await stream(t, true, BASE)
  const after = await stream(t, true)
  console.log(`PERF activity_open_subagent_reads_${STEPS}_steps_3s before=${before.subagentReads} after=${after.subagentReads}`)
  assert.ok(before.subagentReads >= STEPS * 0.8, `baza trebuia să citească la fiecare pas, a citit de ${before.subagentReads} ori`)
  // ~3,2 s de transmisie: o citire la început, apoi cel mult una la 2 s, plus recuperarea finală.
  assert.ok(after.subagentReads >= 1 && after.subagentReads <= 3, `${after.subagentReads} citiri`)
})
