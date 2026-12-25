import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { agentChatCoordinatorWorkerKey } from "../../app/studio/_components/containers/agentChatCoordinatorWorkerKey.ts"
import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

// 1.1.73.4: an agent window open while the Coordinator starts its turn showed
// only the task card (no text, no Stop) until the turn ended.
test("the key changes when the Coordinator's agent starts, works or ends a turn", () => {
  const queued = { state: "queued", nativeWorking: false, updatedAt: "2026-11-23T07:00:00Z", roundCount: 0 }
  const working = { ...queued, state: "working", nativeWorking: true, updatedAt: "2026-11-23T07:00:05Z" }
  const steered = { ...working, roundCount: 1, updatedAt: "2026-11-23T07:01:00Z" }
  const keys = [queued, working, steered].map(agentChatCoordinatorWorkerKey)
  assert.equal(new Set(keys).size, 3)
  assert.equal(agentChatCoordinatorWorkerKey(working), agentChatCoordinatorWorkerKey({ ...working }))
  assert.equal(agentChatCoordinatorWorkerKey(null), null)
})

test("the agent window feeds the light Coordinator and project signals to the history owner", () => {
  const surface = readFileSync(new URL("../../app/studio/_components/containers/useAgentChatProjectsSurface.ts", import.meta.url), "utf8")
  assert.match(surface, /coordinatorWorkerKey = agentChatCoordinatorWorkerKey\(workerTask\)/)
  // The agent's window has only the light coordinator; its task is found there
  // (the full coordinator surface exists only in the coordinator's own chat).
  assert.match(surface, /const windowCoordinator = useCodevalancheStudioAgentWindowCoordinator\(\)/)
  assert.match(surface, /windowCoordinator\.overview\?\.tasks\?\.find\(/)
  assert.doesNotMatch(surface, /coordinator\.overview\?\.tasks\?\.find\(/)
  const container = readFileSync(new URL("../../app/studio/_components/containers/useAgentChatRunStream.ts", import.meta.url), "utf8")
  assert.match(container, /useCodevalancheDesktopAgentRunActions\(\{[^}]*?workspace: \{[^}]*\}[^}]*?externalConversationRevision: input\.externalConversationRevision,\s+coordinatorWorkerKey,/)
})

test("changed worker and project signals refresh the mounted conversation's native history", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    },
    entry: `
      import React, {useEffect, useState} from "react";
      import {createRoot} from "react-dom/client";
      import {useCodevalancheDesktopAgentRunActions} from "@/app/studio/_components/containers/useCodevalancheDesktopAgentRunActions";

      const reads = [];
      globalThis.fetch = async (input, init) => {
        const url = new URL(input, location.href);
        reads.push({ path: url.pathname, root: url.searchParams.get("workspaceRoot"), method: init?.method ?? "GET" });
        return Response.json({ok: true, runs: [{runId: "run-" + reads.length, workspaceId: "work", conversationId: "chat", status: "running"}]});
      };
      function Chat() {
        const [signals, setSignals] = useState({externalConversationRevision: "revision-1", coordinatorWorkerKey: "queued", step: 0});
        const {desktopAgentRunHistory} = useCodevalancheDesktopAgentRunActions({
          workspace: {id: "work", rootDir: "C:/fixture"}, conversationId: "chat", conversationKey: "work:chat",
          modelAuthorityIdentity: "fixture-account", externalConversationRevision: signals.externalConversationRevision,
          coordinatorWorkerKey: signals.coordinatorWorkerKey, setError() {}, setStudioFeedbackToast() {},
          getActiveConversationKey: () => "work:chat", dispatchChatActionForConversation() {}, getConversationChatState: () => ({}),
        });
        useEffect(() => {
          globalThis.historyProbe = {setSignals, step: signals.step, reads};
          globalThis.__ready = true;
        }, [signals]);
        return React.createElement("output", null, desktopAgentRunHistory.map(run => run.runId).join(","));
      }
      createRoot(document.getElementById("root")).render(React.createElement(Chat));
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const reads = () => page.evaluate(() => Reflect.get(globalThis, "historyProbe").reads)
  async function publish(step: number, externalConversationRevision: string | null, coordinatorWorkerKey: string | null) {
    await page.evaluate(signals => Reflect.get(globalThis, "historyProbe").setSignals(signals),
      { step, externalConversationRevision, coordinatorWorkerKey })
    await page.waitForFunction(expected => Reflect.get(globalThis, "historyProbe").step === expected, step)
  }
  assert.deepEqual(await reads(), [], "initial signals do not refresh")
  await publish(1, null, null)
  await publish(2, "revision-1", null)
  assert.deepEqual(await reads(), [], "an absent project revision does not forget the previous revision")
  await publish(3, "revision-1", "queued")
  await page.getByText("run-1", { exact: true }).waitFor({ timeout: 3000 })
  await publish(4, "revision-2", "queued")
  await page.getByText("run-2", { exact: true }).waitFor({ timeout: 3000 })
  await publish(5, "revision-2", "queued")
  assert.deepEqual(await reads(), Array.from({ length: 2 }, () => ({
    path: "/api/codevalanche-desktop/agent/runs", root: "C:/fixture", method: "GET",
  })))
  assert.deepEqual(errors, [])
})
