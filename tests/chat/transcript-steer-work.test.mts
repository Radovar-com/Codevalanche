import assert from "node:assert/strict"
import test from "node:test"
import { expandCodevalancheStudioSteerSegments } from "../../app/studio/_components/containers/codevalancheStudioSteerSegments.ts"

test("3,200 messages with interleaved answers index each user row once", () => {
  let reads = 0
  const turns = Array.from({ length: 3200 }, (_, i) => ({
    get id() {
      if (!(i % 2)) reads++
      return i % 2 ? "answer-" + i : "message:desktop-run-steer:r" + (i + 1) + ":note"
    },
    role: i % 2 ? "assistant" as const : "user" as const,
    createdAt: String(i), body: "AB", liveStatus: null, terminalVerdict: null,
  }))
  const rows = expandCodevalancheStudioSteerSegments(turns, turn => Number(turn.createdAt) % 4 === 1
    ? { body: turn.body, marks: [{ at: 1, steerMessageId: "desktop-run-steer:r" + turn.createdAt + ":note" }] } : null)
  assert.equal(rows.length, 4000)
  assert.deepEqual(rows.slice(0, 5).map(row => row.body), ["A", "AB", "B", "AB", "AB"])
  assert.ok(reads <= turns.length, "User id reads: " + reads)
})

test("a live tail and a persisted answer keep their places around the same steer", () => {
  const turn = { id: "desktop-run-steer:r:note", role: "user" as const, body: "S", createdAt: "2", liveStatus: null, terminalVerdict: null }
  const live = { ...turn, id: "live", role: "assistant" as const, runId: "r", body: "L", liveStatus: "responding" }
  const settled = { ...live, id: "saved", liveStatus: null, body: "AB" }
  const rows = expandCodevalancheStudioSteerSegments([live, turn, settled], entry => entry === settled
    ? { body: entry.body, marks: [{ at: 1, steerMessageId: turn.id }] } : null)
  assert.deepEqual(rows.map(row => row.body), ["L", "A", "S", "B", ""])
  assert.equal(rows.at(-1)?.liveStatus, "responding")
})
