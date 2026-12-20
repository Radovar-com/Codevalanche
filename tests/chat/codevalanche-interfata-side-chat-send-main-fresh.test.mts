import "../_helpers/declareTestRuntime.mts"
/**
 * Audit interfață, Chat lateral > „Trimite în conversația principală”: textul
 * trimis se construiește din raportul chatului lateral, iar raportul se citea
 * o singură dată, la deschiderea tabului. După ce omul întreba ceva și primea
 * răspunsul în chatul lateral, butonul spunea „nimic de trimis” (sau trimitea
 * răspunsul vechi), deși răspunsul nou era pe ecran. Acum, când o rulare a
 * chatului lateral se termină, raportul se citește din nou.
 */
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import * as React from "react"
import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

function AgentChatContainerStub() { return null }

function panel(t: TestContext) {
  const host = createHookHost()
  t.after(() => host.dispose())
  const module = loadWholeModule("app/studio/_components/CodevalancheStudioSideChatPanel.tsx", {
    react: { ...React, ...host.react },
    "@/components/ui/button": { Button: () => null },
    "@/components/ui/screen-states": { LoadingState: () => null, ErrorState: () => null },
    "@/app/studio/_components/containers/AgentChatContainer": { AgentChatContainer: AgentChatContainerStub },
    "@/app/studio/_components/CodevalancheAppIconBadge": { useAppIconBadgeCurrentConversation: () => {} },
  })
  const refreshes: string[] = []
  const parentCalls: string[] = []
  const controller = {
    conversationId: "side-1", records: {}, tabs: ["side-1"], report: { entries: [] }, agentLoopHistory: [],
    isLoading: false, error: null, activate: () => {}, refresh: () => { refreshes.push("refresh") },
    addTab: () => {}, addTabFromMessage: () => {}, selectTab: () => {}, openConversation: () => {}, closeTab: () => false,
  }
  const render = () => host.render(() => module.CodevalancheStudioSideChatPanel({
    composerDraftStorageSubject: { kind: "fixture" },
    controller,
    workspaces: [],
    selectedWorkspace: { id: "ws-1", name: "Proiect" },
    previewSession: null,
    workspaceModelPreference: null,
    intakeReport: null,
    latestWorkspaceSnapshotId: null,
    setError: () => {},
    onConversationRunStateChange: (id: string, state: string) => { parentCalls.push(`${id}:${state}`) },
  }))
  // deno-lint-ignore no-explicit-any
  const find = (node: any): any => {
    if (!node || typeof node !== "object") return null
    if (node.type === AgentChatContainerStub) return node
    for (const child of [node.props?.children].flat(Infinity)) {
      const found = find(child)
      if (found) return found
    }
    return null
  }
  return { container: () => find(render()).props, refreshes, parentCalls }
}

test("o rulare terminată în chatul lateral recitește raportul folosit de „Trimite în principal”", (t) => {
  const p = panel(t)
  p.container().onConversationRunStateChange("side-1", "running")
  assert.deepEqual(p.refreshes, [], "cât rulează, nu se recitește")
  p.container().onConversationRunStateChange("side-1", "completed")
  assert.deepEqual(p.refreshes, ["refresh"], "după răspuns, raportul se citește din nou")
  p.container().onConversationRunStateChange("side-1", "idle")
  assert.deepEqual(p.refreshes, ["refresh", "refresh"], "și după o oprire")
})

test("stările de rulare ajung în continuare la shell, neschimbate", (t) => {
  const p = panel(t)
  p.container().onConversationRunStateChange("side-1", "running")
  p.container().onConversationRunStateChange("side-1", "completed")
  assert.deepEqual(p.parentCalls, ["side-1:running", "side-1:completed"])
})
