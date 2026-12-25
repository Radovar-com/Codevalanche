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
 * la 150 ms și numără randările (închis) și cererile (deschis).
 *
 * The commit it was first compared with is not in the public history. The
 * control beside the real hook does what the old one did: it follows the same
 * run's steps whether or not the panel is open, and asks once per notification
 * while it is. It proves on every run that the stream really notifies each step.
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
import { acceptCodevalancheAgentRunStepsLiveEvent, subscribeCodevalancheAgentRunSteps } from "@/app/studio/_components/codevalancheAgentRunStepsStore";

const stats = { renders: 0, subagentReads: 0, otherReads: 0, controlRenders: 0, controlReads: 0 };
window.__stats = stats;
window.fetch = async (url) => {
  const text = String(url);
  if (text === "/control") { stats.controlReads += 1; return Response.json({ ok: true }); }
  if (text.includes("subagents=summary")) { stats.subagentReads += 1; return Response.json({ ok: true, subagents: [] }); }
  stats.otherReads += 1;
  return Response.json({ ok: true, runId: "run_live", steps: null });
};
const entries = Array.from({ length: 40 }, (_, index) => ({ id: "m" + index, kind: index % 2 ? "agent" : "user", relatedId: index === 39 ? "run_live" : null, body: "Message " + index + " with a link https://github.com/acme/app/pull/" + (index + 1) + " and more words. ".repeat(20) }));
let setOpen = () => {};
function Summary() {
  stats.renders += 1;
  const [open, set] = React.useState(${"${OPEN}"});
  setOpen = set;
  useCodevalancheStudioActivityConversation({ workspaceId: "w1", conversationId: "c1", open, entries, repository: "acme/app" });
  return null;
}
const controlVersion = { current: 0 };
const followControl = (listener) => subscribeCodevalancheAgentRunSteps("run_live", () => { controlVersion.current += 1; listener(); });
function Control() {
  stats.controlRenders += 1;
  const version = React.useSyncExternalStore(followControl, () => controlVersion.current);
  React.useEffect(() => { if (${"${OPEN}"}) void fetch("/control"); }, [version]);
  return null;
}
window.__accept = (event) => acceptCodevalancheAgentRunStepsLiveEvent({ conversationKey: "w1:c1", event, workspaceRoot: ${JSON.stringify(PROJECT)} });
flushSync(() => createRoot(document.getElementById("root")).render(React.createElement(React.Fragment, null, React.createElement(Summary), React.createElement(Control))));
window.__ready = true;
`

async function stream(t: test.TestContext, open: boolean) {
  const bundle = await buildCodevalancheChromiumBundle({
    entry: ENTRY.replaceAll("${OPEN}", String(open)),
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      // The list of live runs is the engine's feed: it names this run for the conversation that asks.
      "app/studio/_components/useCodevalancheRunningWork": `
        exports.runningWorkStreamEnabled = false;
        exports.useCodevalancheRunningWorkConversationRun = ({ conversationId }) => ({ runId: conversationId === "c1" ? "run_live" : null, sessionScope: null });
        exports.readCurrentRunningWorkSnapshot = exports.subscribeCodevalancheRunningWork = () => { throw new Error("unexpected running-work read"); };
      `,
    },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle)
  const [started, ...steps] = liveRun("run_live")
  await page.evaluate((event) => (globalThis as unknown as { __accept: (event: unknown) => void }).__accept(event), started as unknown)
  await page.waitForTimeout(300)
  const result = await page.evaluate(async (events: unknown[]) => {
    const window_ = globalThis as unknown as { __stats: { renders: number; subagentReads: number; controlRenders: number; controlReads: number }; __accept: (event: unknown) => void }
    const before = { ...window_.__stats }
    for (const event of events) {
      window_.__accept(event)
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
    const now = window_.__stats
    return { renders: now.renders - before.renders, subagentReads: now.subagentReads - before.subagentReads,
      controlRenders: now.controlRenders - before.controlRenders, controlReads: now.controlReads - before.controlReads }
  }, steps as unknown[])
  assert.deepEqual(errors, [])
  return result
}

test("cu panoul închis, un agent care transmite nu mai re-randează rezumatul", async (t) => {
  const after = await stream(t, false)
  console.log(`PERF activity_closed_renders_${STEPS}_steps control=${after.controlRenders} after=${after.renders}`)
  assert.ok(after.controlRenders >= STEPS * 0.8, `martorul trebuia să re-randeze la fiecare pas, a re-randat de ${after.controlRenders} ori`)
  assert.ok(after.renders <= 1, `cu panoul închis rămân ${after.renders} randări`)
})

test("cu panoul deschis, subagenții unei rulări live se citesc cel mult o dată la 2 s", async (t) => {
  const after = await stream(t, true)
  console.log(`PERF activity_open_subagent_reads_${STEPS}_steps_3s control=${after.controlReads} after=${after.subagentReads}`)
  assert.ok(after.controlReads >= STEPS * 0.8, `martorul trebuia să citească la fiecare pas, a citit de ${after.controlReads} ori`)
  // ~3,2 s de transmisie: o citire la început, apoi cel mult una la 2 s, plus recuperarea finală.
  assert.ok(after.subagentReads >= 1 && after.subagentReads <= 3, `${after.subagentReads} citiri`)
})
