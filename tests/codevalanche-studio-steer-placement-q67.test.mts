import assert from "node:assert/strict"
import test from "node:test"

// A namespace import, so each test states its own failure on code without the fix.
import * as conversationProjection from "../app/studio/_components/containers/codevalancheStudioConversationProjection.ts"

const { projectCodevalancheStudioConversationTurns } = conversationProjection
const readCodevalancheStudioSteeredMessageRunId = (id: string | null) => {
  const read = (conversationProjection as Record<string, unknown>).readCodevalancheStudioSteeredMessageRunId
  assert.equal(typeof read, "function", "the projection names the run a steered message went into")
  return (read as (value: string | null) => string | null)(id)
}

/**
 * Lot D — D3, Q67 (installed 0.2.7820, 25 Sep 2026): a message sent with
 * Steer into a running turn was shown BELOW the turn's final answer, so it read
 * as a message nobody answered -- although the agent acted on it (the steps
 * show the command it asked for).
 *
 * Why: the steer route saves the message as `desktop-run-steer:<runId>:<id>`
 * WITHOUT the run's id on purpose (the projection joins a run's messages by
 * `run:<runId>:user`, and the steer must sit next to the prompt, not replace
 * it), and a run's prompt and answer are anchored at the run's EARLIEST time,
 * so a runless message written mid-run sorted after both.
 *
 * Now: once the run's answer is settled on screen, the steer travels with its
 * run -- after the prompt, before the answer, in the order steers were sent --
 * for the saved conversation and for the live one alike.
 */

const RUN = "run_14_7a1c"
const NEXT_RUN = "run_15_09be"

function server(entry: { id: string; kind: "user" | "agent"; body: string; createdAt: string; relatedId: string | null }) {
  return { ...entry, title: entry.kind === "user" ? "Prompt" : "Codex", status: "neutral" as const }
}

test("Q67: in the saved conversation a steered message sits between its run's prompt and its answer", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [
      server({ id: `message:desktop-run-user:${RUN}`, kind: "user", body: "Wait 150 seconds.", createdAt: "2026-09-25T10:00:00.000Z", relatedId: RUN }),
      server({ id: `message:desktop-run-steer:${RUN}:steer_7k2`, kind: "user", body: "Also print the date.", createdAt: "2026-09-25T10:01:10.000Z", relatedId: null }),
      server({ id: `message:desktop-run-steer:${RUN}:steer_8m3`, kind: "user", body: "And the time zone.", createdAt: "2026-09-25T10:01:40.000Z", relatedId: null }),
      server({ id: "message:assistant-1", kind: "agent", body: "Waited 150 s; the date and time zone are printed above.", createdAt: "2026-09-25T10:02:40.000Z", relatedId: RUN }),
      server({ id: `message:desktop-run-user:${NEXT_RUN}`, kind: "user", body: "Thanks. Now the weather.", createdAt: "2026-09-25T10:03:00.000Z", relatedId: NEXT_RUN }),
      server({ id: "message:assistant-2", kind: "agent", body: "I can't check the weather.", createdAt: "2026-09-25T10:03:20.000Z", relatedId: NEXT_RUN }),
    ],
    localEntries: [],
  })
  assert.deepEqual(turns.map((turn) => turn.body), [
    "Wait 150 seconds.",
    "Also print the date.",
    "And the time zone.",
    "Waited 150 s; the date and time zone are printed above.",
    "Thanks. Now the weather.",
    "I can't check the weather.",
  ])
  // The steer keeps its own identity: it is never the run's prompt.
  assert.equal(turns[1]!.runId, null)
  assert.equal(turns[0]!.runId, RUN)
})

test("Q67: the live conversation ends the same way, and a steer under a still-streaming answer stays where it was typed", () => {
  const prompt = {
    id: "desktop-user-draft-1", role: "user" as const, title: "You", body: "Wait 150 seconds.",
    createdAt: "2026-09-25T10:00:00.000Z", modelId: "codex:gpt-6-astra", runId: RUN,
  }
  const steer = {
    id: `desktop-run-steer:${RUN}:steer_7k2`, role: "user" as const, title: "You", body: "Also print the date.",
    createdAt: "2026-09-25T10:01:10.000Z", modelId: "codex:gpt-6-astra", runId: null,
  }
  const streaming = {
    id: "desktop-assistant-draft-1", role: "assistant" as const, title: "codex:gpt-6-astra", body: "Waiting…",
    createdAt: "2026-09-25T10:00:01.000Z", modelId: "codex:gpt-6-astra", runId: null, status: "responding" as const,
  }
  const live = projectCodevalancheStudioConversationTurns({ serverEntries: [], localEntries: [prompt, streaming, steer] })
  assert.deepEqual(live.map((turn) => turn.id), [prompt.id, streaming.id, steer.id], "while the answer is written the steer stays under it")

  // The run finished: the answer entry is bound to the run, the steer moves above it.
  const finished = { ...streaming, body: "Waited 150 s; the date is printed above.", createdAt: "2026-09-25T10:02:40.000Z", runId: RUN, status: "done" as const }
  const ended = projectCodevalancheStudioConversationTurns({ serverEntries: [], localEntries: [prompt, steer, finished] })
  assert.deepEqual(ended.map((turn) => turn.id), [prompt.id, steer.id, finished.id])
})

test("Q67: only a steer's own id names a run; other messages keep their time", () => {
  assert.equal(readCodevalancheStudioSteeredMessageRunId(`desktop-run-steer:${RUN}:steer_7k2`), RUN)
  assert.equal(readCodevalancheStudioSteeredMessageRunId(`message:desktop-run-steer:${RUN}:steer_7k2`), RUN)
  assert.equal(readCodevalancheStudioSteeredMessageRunId("desktop-run-steer:resend:prompt-4"), null)
  assert.equal(readCodevalancheStudioSteeredMessageRunId("message:desktop-run-user:run_1"), null)
  assert.equal(readCodevalancheStudioSteeredMessageRunId(null), null)

  // A steer whose run has no answer in this conversation keeps its own time.
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [
      server({ id: `message:desktop-run-user:${RUN}`, kind: "user", body: "Start.", createdAt: "2026-09-25T10:00:00.000Z", relatedId: RUN }),
      server({ id: "message:user-2", kind: "user", body: "A note of my own.", createdAt: "2026-09-25T10:00:30.000Z", relatedId: null }),
      server({ id: "message:desktop-run-steer:run_99_gone:steer_1", kind: "user", body: "Steered elsewhere.", createdAt: "2026-09-25T10:00:40.000Z", relatedId: null }),
    ],
    localEntries: [],
  })
  assert.deepEqual(turns.map((turn) => turn.body), ["Start.", "A note of my own.", "Steered elsewhere."])
})
