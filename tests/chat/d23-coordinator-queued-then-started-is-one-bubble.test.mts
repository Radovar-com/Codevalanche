import assert from "node:assert/strict"
import test from "node:test"
import { projectCodevalancheStudioConversationTurns } from "../../app/studio/_components/containers/codevalancheStudioConversationProjection.ts"

// D23 coordinator (1.1.77, 27 Nov 2026, kept profile lant-1177-271834/profil-d23): the agent's turn ended
// while its background command ran; the Coordinator's correction came 0,8 s later, so it waited
// (`missions-queued:1`, "From Coordinator, for its next turn"), and 0,9 s after that it started the
// agent's next turn (`desktop-run-user:run_missions_…`, the same words).
// RETIRED: both were drawn, two "From Coordinator" boxes, one still saying it waits for the next turn.
const words = "At step 2 append exactly one line containing COD_1 to pas2.txt. Do not truncate the file."
const first = "run_missions_f443", next = "run_missions_9547"
const user = (id: string, body: string, createdAt: string, relatedId: string | null) =>
  ({ id: `message:${id}`, kind: "user" as const, title: "", body, createdAt, relatedId, status: "neutral" as const })
const task = user(`desktop-run-user:${first}`, "Two-file task", "2026-11-27T18:46:22.314Z", first)
const answer = { id: `message:desktop-run-assistant:${first}`, kind: "agent" as const, title: "", body: "The wait runs in the background.",
  createdAt: "2026-11-27T18:46:44.990Z", relatedId: first, status: "success" as const }
const queued = (n = 1, body = words, at = "2026-11-27T18:46:45.778Z") => user(`missions-queued:${n}`, body, at, null)
const started = (run = next, body = words, at = "2026-11-27T18:46:46.712Z") => user(`desktop-run-user:${run}`, body, at, run)
type Row = ReturnType<typeof user> | typeof answer
const corrections = (serverEntries: Row[]) =>
  projectCodevalancheStudioConversationTurns({ serverEntries, localEntries: [] }).filter(turn => turn.role === "user" && turn.id !== task.id)

test("a correction that waited and then started the next turn is one message, that turn's", () => {
  for (const order of [[task, answer, queued(), started()], [task, answer, started(), queued()]]) {
    const turns = corrections(order)
    assert.equal(turns.length, 1, "one message on screen")
    assert.equal(turns[0]!.serverEntryId, `message:desktop-run-user:${next}`, "the turn it started is the one shown, no longer waiting")
    assert.equal(turns[0]!.runId, next)
  }
})

test("a waiting correction stays until a turn starts with its words, and pairs once", () => {
  assert.equal(corrections([task, answer, queued()]).length, 1, "still waiting: shown")
  assert.equal(corrections([task, answer, queued(), started(next, words + " Then reply.")]).length, 2, "other words")
  assert.equal(corrections([task, answer, queued(), started(), queued(2, words, "2026-11-27T18:50:00.000Z")]).length, 2,
    "the same words sent again wait as a second message")
  assert.equal(corrections([task, answer, queued(), started(), queued(2, words, "2026-11-27T18:50:00.000Z"), started("run_missions_c0de", words, "2026-11-27T18:50:01.000Z")]).length, 2,
    "each waiting message pairs with its own turn")
  assert.equal(corrections([task, answer, started(next, words, "2026-11-27T18:40:00.000Z"), queued()]).length, 2,
    "a turn that started before the words waited is not theirs")
  const owner = user(`desktop-run-user:run_7_owner`, words, "2026-11-27T18:46:46.712Z", "run_7_owner")
  assert.equal(corrections([task, answer, queued(), owner]).length, 2, "the person's own turn with the same words stays theirs")
})

test("two identical corrections waiting together each pair with one later turn", () => {
  const earlier = queued(1, words, "2026-11-27T18:46:45.778Z")
  const later = queued(2, words, "2026-11-27T18:46:46.001Z")
  const firstStarted = started(next, words, "2026-11-27T18:46:46.712Z")
  const secondStarted = started("run_missions_c0de", words, "2026-11-27T18:46:47.021Z")
  const turns = corrections([task, answer, earlier, later, firstStarted, secondStarted])
  assert.deepEqual(turns.map(turn => turn.runId), [next, "run_missions_c0de"])
})

// F03: `next_start` in the engine joins everything that waits with a blank line, corrections first.
test("several waiting messages taken by one turn are that turn, and only those", () => {
  const blue = queued(1, "Use blue."), docs = queued(2, "Then write the docs.\n\nKeep them short.", "2026-11-27T18:46:46.001Z")
  const both = started(next, "Then write the docs.\n\nKeep them short.\n\nUse blue.")
  for (const order of [[task, answer, blue, docs, both], [task, answer, both, docs, blue]])
    assert.deepEqual(corrections(order).map(turn => turn.id), [both.id])
  const later = queued(3, "Use blue.", "2026-11-27T18:50:00.000Z")
  assert.deepEqual(corrections([task, answer, blue, docs, both, later]).map(turn => turn.id), [both.id, later.id], "sent after the start: still waiting")
  const twice = queued(4, "Use blue.", "2026-11-27T18:46:46.002Z")
  assert.equal(corrections([task, answer, blue, twice, started(next, "Use blue.\n\nUse blue.")]).length, 1, "the same words twice are two messages of that turn")
  assert.equal(corrections([task, answer, blue, twice, docs, both]).length, 2, "one of two equal messages left waiting stays")
  assert.equal(corrections([task, answer, blue, docs, started(next, "Use blue.\n\nThen write the docs.\n\nKeep them short.\n\nAnd more.")]).length, 3, "a turn with other words takes none")
  const again = started("run_missions_c0de", "Use blue.\n\nThen write the docs.\n\nKeep them short.", "2026-11-27T18:51:00.000Z")
  assert.equal(corrections([task, answer, blue, docs, both, again]).length, 2, "each waiting message goes with one turn")
})
