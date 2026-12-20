import assert from "node:assert/strict"
import test from "node:test"
import { projectCodevalancheStudioConversationTurns } from "../../app/studio/_components/containers/codevalancheStudioConversationProjection.ts"

// SOL-24n 0028 (1.1.75 R2, D23 coordinator): a Coordinator correction the agent's running turn took is
// saved twice in the agent's chat: by the steer route (`desktop-run-steer:<run>:<id>`, no run id on
// purpose) and by Projects (`missions-delivered:<run>:<intent>`, drawn as the "From Coordinator" box).
// RETIRED: both were drawn, a plain bubble and the box, with the same words.
const run = "run_missions_346e", words = "Wait until the sleep 90 has completed, then append exactly one line."
const row = (id: string, createdAt: string, extra: Record<string, unknown> = {}) => ({ id: `message:${id}`, kind: "user" as const, title: "You",
  body: words, createdAt, relatedId: null, status: "neutral" as const, ...extra })
const prompt = { id: "message:desktop-run-user:" + run, kind: "user" as const, title: "Task", body: "Two-file task", createdAt: "2026-11-24T21:30:00.000Z", relatedId: run, status: "neutral" as const }
const steer = (extra: Record<string, unknown> = {}) => row(`desktop-run-steer:${run}:intent_1`, "2026-11-24T21:33:10.000Z", extra)
const delivered = (extra: Record<string, unknown> = {}) => row(`missions-delivered:${run}:intent_1`, "2026-11-24T21:33:10.400Z", extra)
const users = (serverEntries: Array<ReturnType<typeof row> | typeof prompt>) =>
  projectCodevalancheStudioConversationTurns({ serverEntries, localEntries: [] }).filter(turn => turn.role === "user" && turn.body === words)

test("a Coordinator correction taken into the running turn is one message, the From Coordinator one", () => {
  for (const order of [[prompt, steer(), delivered()], [prompt, delivered(), steer()]]) {
    const turns = users(order)
    assert.equal(turns.length, 1, "one message on screen")
    assert.equal(turns[0]!.serverEntryId, `message:missions-delivered:${run}:intent_1`, "the Coordinator's framed row is the one shown")
  }
})

test("other words, or the same words into another run, stay their own messages", () => {
  const corrections = (serverEntries: Array<ReturnType<typeof row> | typeof prompt>) =>
    projectCodevalancheStudioConversationTurns({ serverEntries, localEntries: [] }).filter(turn => turn.role === "user" && turn.id !== prompt.id)
  assert.equal(corrections([prompt, steer(), delivered({ body: words + " Then reply." })]).length, 2, "other words")
  assert.equal(corrections([prompt, steer(), row(`missions-delivered:run_missions_other:intent_1`, "2026-11-24T21:33:10.400Z")]).length, 2, "another run")
  assert.equal(corrections([prompt, steer(), row(`desktop-run-steer:${run}:intent_2`, "2026-11-24T21:34:00.000Z")]).length, 2, "the person's own steer with the same words stays theirs")
  const again = row(`missions-delivered:${run}:intent_2`, "2026-11-24T21:34:00.000Z")
  assert.equal(corrections([prompt, steer(), delivered(), again]).length, 2, "the same correction sent again is a second message")
  assert.equal(corrections([prompt, steer(), delivered(), row(`desktop-run-steer:${run}:intent_2`, "2026-11-24T21:34:00.000Z"), again]).length, 2, "each delivery pairs with its own steer")
})
