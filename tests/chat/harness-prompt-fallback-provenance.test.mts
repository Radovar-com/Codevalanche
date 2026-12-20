import "../_helpers/declareTestRuntime.mts"
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
registerRepositoryImportResolution()
const { CodevalancheWorkspaceConversationMessageSchema } = await import("../../lib/codevalanche/workspace/workspaceConversationMessages.ts")
const { projectConversationMessageAnnotations } = await import("../../lib/codevalanche/workspace/workspaceConversationMessageAnnotations.ts")
const { buildAgentChatWatchedRunUserEntry } = await import("../../app/studio/_components/containers/agentChatWatchedRunLive.ts")

test("the real message writer strips client fallback annotations and retains only the trusted canonical user mark", async () => {
  const { createCodevalancheWorkspace } = await import("../../lib/codevalanche/workspace/workspaceStore.ts")
  const { createWorkspaceConversation } = await import("../../lib/codevalanche/workspace/workspaceConversations.ts")
  const { appendWorkspaceConversationMessages, listWorkspaceConversationMessages } = await import("../../lib/codevalanche/workspace/workspaceConversationMessages.ts")
  const workspace = await createCodevalancheWorkspace({ name: "Fallback provenance", templateId: "general_code_project" })
  const conversation = await createWorkspaceConversation({ workspaceId: workspace.id })
  const make = (run: string, role: "user" | "assistant" = "user") => ({ id: `desktop-run-${role}:${run}`, conversationId: conversation.id, role, title: "Harness turn",
    body: "Started by Claude Code", runId: run, createdAt: "2026-11-13T01:00:00Z", promptOrigin: "harness_turn" as const, promptBodyKind: "harness_turn_fallback" as const })
  await appendWorkspaceConversationMessages({ workspaceId: workspace.id, conversationId: conversation.id, messages: [make("client")] })
  await appendWorkspaceConversationMessages({ workspaceId: workspace.id, conversationId: conversation.id, trustRuntimeProvenance: true,
    messages: [make("native"), make("quote", "assistant"), { ...make("custom"), id: "custom-row" }] })
  const rows = await listWorkspaceConversationMessages({ workspaceId: workspace.id, conversationId: conversation.id })
  assert.equal(rows.length, 4)
  for (const row of rows) {
    assert.equal(row.body, "Started by Claude Code")
    assert.equal(row.promptBodyKind, row.runId === "native" ? "harness_turn_fallback" : undefined, row.id)
  }
})

test("stored harness fallback provenance survives the real message schema and transcript annotation projection", () => {
  const message = CodevalancheWorkspaceConversationMessageSchema.parse({ id: "desktop-run-user:run", conversationId: "conversation", role: "user", title: "Harness turn",
    body: "Started by Claude Code", modelId: "claude:fixture", runId: "run", createdAt: "2026-11-13T01:00:00Z", promptOrigin: "harness_turn", promptBodyKind: "harness_turn_fallback" })
  assert.equal((message as any).promptBodyKind, "harness_turn_fallback")
  assert.equal((projectConversationMessageAnnotations(message) as any).promptBodyKind, "harness_turn_fallback")
  const future = CodevalancheWorkspaceConversationMessageSchema.parse({ ...message, promptBodyKind: "future-unknown" })
  assert.equal((future as any).promptBodyKind, undefined)
  assert.equal(future.body, message.body, "unknown annotations never erase stored words")
})

function events(input: Record<string, unknown>) {
  const event = (seq: number, kind: string, payload: unknown) => ({ v: 1, runId: "run", seq, ts: "2026-11-13T01:00:00Z", kind, payloadV: 1, payload })
  return [event(1, "run.started", { engine: { selectedModelId: "claude:fixture" } }), event(2, "tool.requested", { capabilityId: "external_agent.run", input })] as any
}

test("adopted background fallback creates no synthetic user bubble, while real and historical harness words stay exact", () => {
  const input = { harnessTurn: true, harnessTurnPromptFallback: true, displayPrompt: "Started by Claude Code" }
  assert.equal(buildAgentChatWatchedRunUserEntry({ runId: "run", events: events(input) }), null)
  for (const notice of ["A background task finished.", "Started by Claude Code"]) {
    const real = buildAgentChatWatchedRunUserEntry({ runId: "run", events: events({ harnessTurn: true, displayPrompt: notice }) })
    assert.equal(real?.body, notice, "unmarked native notice text is never guessed from English copy")
  }
  const notHarness = buildAgentChatWatchedRunUserEntry({ runId: "run", events: events({ harnessTurnPromptFallback: true, displayPrompt: "Owner words" }) })
  assert.equal(notHarness, null, "a fallback bit alone cannot create harness provenance")
})
