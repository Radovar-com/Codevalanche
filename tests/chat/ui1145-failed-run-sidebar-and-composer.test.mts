import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheStudioSidebarLiveRunKey, readCodevalancheStudioSidebarLiveRunKeys, codevalancheStudioSidebarLiveRunKey } from "../../app/studio/_components/codevalancheStudioSidebarRowActivity.ts"
import { settleAgentChatDesktopFailedDraft } from "../../app/studio/_components/containers/agentChatFailedDraftSettlement.ts"

// ui-1145, item 3 (owner, 9 Nov 2026): "Run failed" on the left while the
// row's spinner kept turning; the sent message twice, in the conversation and
// back in the composer.
const row = (conversationId: string, status: string) => ({ workspaceId: "w", conversationId, liveness: "live" as const, needsAttention: null, status: status as never })

test("an interrupted run stays reachable but its row does not spin; a running one still does", () => {
  const keys = readCodevalancheStudioSidebarLiveRunKeys(buildCodevalancheStudioSidebarLiveRunKey([row("stopped", "interrupted"), row("busy", "running")]))
  assert.equal(keys.has(codevalancheStudioSidebarLiveRunKey("w", "stopped")), false)
  assert.equal(keys.has(codevalancheStudioSidebarLiveRunKey("w", "busy")), true)
})

test("a failed run the server took leaves the composer empty; one that never reached it gives the words back", () => {
  const calls: string[] = []
  const ports = { restoreSubmittedDraftToComposer: () => { calls.push("restore") }, clearSubmittedComposerDraft: () => { calls.push("clear") } }
  settleAgentChatDesktopFailedDraft(ports as never, {} as never, {} as never, "run_1")
  settleAgentChatDesktopFailedDraft(ports as never, {} as never, {} as never, "")
  settleAgentChatDesktopFailedDraft(ports as never, {} as never, {} as never, null)
  assert.deepEqual(calls, ["clear", "restore", "restore"])
})
