import assert from "node:assert/strict"
import test from "node:test"
import { projectCodevalancheStudioConversationTurns } from "../../app/studio/_components/containers/codevalancheStudioConversationProjection.ts"

// SOL-24n 0022 (campaign 1.1.75, D14 round 3): between admission and its receipt the server already
// lists the run's prompt row (stamped with promptCreatedAt) while the person's copy has no run id yet.
const at = "2026-11-24T19:21:08.357Z", words = "Reply exactly PING_3. Nothing else."
const server = (extra: Record<string, unknown> = {}) => ({ id: "message:desktop-run-user:run_a", kind: "user" as const, title: "Prompt", body: words,
  createdAt: at, relatedId: "run_a", status: "neutral" as const, ...extra })
const local = (extra: Record<string, unknown> = {}) => ({ id: "local-user-1", role: "user" as const, title: "You", body: words, createdAt: at,
  modelId: "claude:test", runId: null, ...extra })
const users = (turns: ReturnType<typeof projectCodevalancheStudioConversationTurns>) => turns.filter(turn => turn.role === "user")

test("the person's unbound copy and the run's prompt row stamped at the same moment are one bubble", () => {
  const turns = users(projectCodevalancheStudioConversationTurns({ serverEntries: [server()], localEntries: [local()] }))
  assert.equal(turns.length, 1)
  assert.deepEqual([turns[0]!.runId, turns[0]!.localEntryId], ["run_a", "local-user-1"], "the server row, holding the person's copy")
})

test("the same words sent at another moment, or other words at the same moment, stay their own bubbles", () => {
  assert.equal(users(projectCodevalancheStudioConversationTurns({ serverEntries: [server()], localEntries: [local({ createdAt: "2026-11-24T19:21:09.001Z" })] })).length, 2)
  assert.equal(users(projectCodevalancheStudioConversationTurns({ serverEntries: [server()], localEntries: [local({ body: "Another message" })] })).length, 2)
  assert.equal(users(projectCodevalancheStudioConversationTurns({ serverEntries: [server()], localEntries: [local({ runId: "run_b" })] })).length, 2, "a copy bound to another run is that run's")
})
