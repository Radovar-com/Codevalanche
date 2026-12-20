import assert from "node:assert/strict"
import test from "node:test"

import { projectCodevalancheStudioConversationTurns } from "../app/studio/_components/containers/codevalancheStudioConversationProjection.ts"
import {
  applyAgentChatDesktopProtocolStreamEvent,
  createAgentChatHarnessTelemetry,
} from "../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import { studioReducer } from "../app/studio/_state/studioReducer.ts"
import type { StudioAction, StudioChatLocalEntry, StudioChatState, StudioState } from "../app/studio/_state/studioReducer.ts"
import type { CodevalancheAgentEvent } from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  buildCodevalancheHarnessSteerDeliveredEnvelope,
  buildCodevalancheHarnessSteerPickedUpEnvelope,
} from "../lib/agent/codevalancheAgentHarnessTelemetry.ts"

/**
 * Item 2 (owner, 7 Oct 2026, installed 0.2.87xx): the person sent three
 * messages into a running Codex turn. They showed BELOW the answer, while the
 * agent's later paragraphs -- its answers to those very messages -- kept
 * growing the text ABOVE them ("Receiving response · 13m 28s", then the three
 * messages, then nothing). The run's events say where each message went in:
 * the provider records the steer as landed, in order with the answer deltas.
 * What the run wrote after that goes under the message, as a new piece of the
 * answer; what it was already writing stays above. Faithful to the events:
 * no text is invented, dropped or reordered, only shown in the right bubble.
 */

const RUN = "run_31_b7e2"
const STEER_1 = `desktop-run-steer:${RUN}:steer_a1`
const STEER_2 = `desktop-run-steer:${RUN}:steer_b2`
const STEER_3 = `desktop-run-steer:${RUN}:steer_c3`

function local(entry: Partial<StudioChatLocalEntry> & Pick<StudioChatLocalEntry, "id" | "role" | "body" | "createdAt">): StudioChatLocalEntry {
  return { title: entry.role === "user" ? "You" : "Codex", modelId: "codex:gpt-6-luna", ...entry }
}

const PROMPT = local({ id: "desktop-user-d1", role: "user", body: "Read the project.", createdAt: "2026-10-07T20:00:00.000Z", runId: RUN })
const steer = (id: string, body: string, createdAt: string) => local({ id, role: "user", body, createdAt, runId: null })

test("item 2: while the run streams, what it wrote after a steer sits under that steer", () => {
  const first = "I found the cause: the panel is 850 px."
  const second = "Yes, I will check the browser."
  const live = local({
    id: "desktop-assistant-d1", role: "assistant", body: `${first}\n\n${second}`,
    createdAt: "2026-10-07T20:00:01.000Z", runId: null, status: "responding",
    steerSegments: [{ steerMessageId: STEER_1, at: first.length + 2 }],
  })
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [PROMPT, live, steer(STEER_1, "the browser stopped", "2026-10-07T20:05:00.000Z")],
  })
  assert.deepEqual(turns.map((turn) => turn.body), ["Read the project.", first, "the browser stopped", second])
  // The piece the steer closed is final text; the run writes into the last one,
  // which keeps the entry's own id so the stream and the footer still find it.
  assert.deepEqual(turns.map((turn) => turn.id), [PROMPT.id, `${live.id}::before:${STEER_1}`, STEER_1, live.id])
  const steer1 = { id: STEER_1, createdAt: "2026-10-07T20:05:00.000Z" }
  assert.deepEqual(turns[1]!.steerSegment, { index: 0, count: 2, runLive: true, open: false, answerBody: live.body, start: 0, end: first.length + 2, afterSteer: null, beforeSteer: steer1, takenSteerIds: [] })
  assert.equal(turns[1]!.liveStatus, null)
  assert.deepEqual(turns[3]!.steerSegment, { index: 1, count: 2, runLive: true, open: true, answerBody: live.body, start: first.length + 2, end: live.body.length, afterSteer: steer1, beforeSteer: null, takenSteerIds: [STEER_1] })
  assert.equal(turns[3]!.liveStatus, "responding")
})

test("Maintainer 5 Dec 2026: a message steered into a live run the agent has not written after yet ends the answer's stretch; the run's later steps go under it", () => {
  const words = "Before that: the server stopped. Now I look at Back."
  const live = local({
    id: "desktop-assistant-d1", role: "assistant", body: words,
    createdAt: "2026-10-07T20:00:01.000Z", runId: RUN, status: "running_tool",
  })
  const sentAt = "2026-10-07T20:05:00.000Z"
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [PROMPT, live, steer(STEER_1, "say why the server stopped", sentAt)],
  })
  // The answer so far stays above the message; an empty open stretch for what the run does next sits under it.
  assert.deepEqual(turns.map((turn) => [turn.role, turn.body]), [
    ["user", "Read the project."], ["assistant", words], ["user", "say why the server stopped"], ["assistant", ""],
  ])
  assert.deepEqual(turns[1]!.steerSegment, {
    index: 0, count: 2, runLive: true, open: false, answerBody: words, start: 0, end: words.length,
    afterSteer: null, beforeSteer: { id: STEER_1, createdAt: sentAt }, takenSteerIds: [],
  })
  assert.deepEqual(turns[3]!.steerSegment, {
    index: 1, count: 2, runLive: true, open: true, answerBody: words, start: words.length, end: words.length,
    // COR-V: placed by time under a message only delivered -- not a take-over, so no "See what followed".
    afterSteer: { id: STEER_1, createdAt: sentAt }, beforeSteer: null, takenSteerIds: [],
  })
  assert.equal(turns[3]!.id, live.id, "the open stretch keeps the live entry's id")
  // Once the run has ended with nothing after the message, the answer is one bubble again (no empty stretch).
  const ended = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [PROMPT, { ...live, status: "done" }, steer(STEER_1, "say why the server stopped", sentAt)],
  })
  assert.equal(ended.filter((turn) => turn.role === "assistant").length, 1)
  assert.equal(ended.some((turn) => turn.steerSegment), false)
})

test("item 2: three steers, and one whose message is not on screen yet keeps its words above", () => {
  const parts = ["Panel height fixed.", "Yes, verifying.", "Understood, scaling too.", "Columns kept."]
  const body = parts.join("\n\n")
  const at = (index: number) => parts.slice(0, index).join("\n\n").length + 2
  const live = local({
    id: "desktop-assistant-d1", role: "assistant", body, createdAt: "2026-10-07T20:00:01.000Z", runId: null, status: "responding",
    steerSegments: [{ steerMessageId: STEER_1, at: at(1) }, { steerMessageId: STEER_2, at: at(2) }, { steerMessageId: STEER_3, at: at(3) }],
  })
  // The steer route has not answered for the third message yet: it is not in the transcript.
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [PROMPT, live, steer(STEER_1, "browser stopped", "2026-10-07T20:05:00.000Z"), steer(STEER_2, "fix the chevrons", "2026-10-07T20:07:00.000Z")],
  })
  assert.deepEqual(turns.map((turn) => turn.body), [
    "Read the project.", parts[0], "browser stopped", parts[1], "fix the chevrons", `${parts[2]}\n\n${parts[3]}`,
  ])
})

test("item 2: the settled answer keeps its pieces while its text still holds them; otherwise Q67 stands", () => {
  const first = "Cause found."
  const second = "Browser restarted."
  const settledLocal = local({
    id: "desktop-assistant-d1", role: "assistant", body: `${first}\n\n${second}`, createdAt: "2026-10-07T20:10:00.000Z",
    runId: RUN, status: "done", steerSegments: [{ steerMessageId: STEER_1, at: first.length + 2 }],
  })
  const server = (body: string) => [
    { id: `message:desktop-run-user:${RUN}`, kind: "user" as const, title: "Prompt", body: "Read the project.", createdAt: "2026-10-07T20:00:00.000Z", relatedId: RUN, status: "neutral" as const },
    { id: `message:${STEER_1}`, kind: "user" as const, title: "Prompt", body: "the browser stopped", createdAt: "2026-10-07T20:05:00.000Z", relatedId: null, status: "neutral" as const },
    { id: `message:desktop-run-assistant:${RUN}`, kind: "agent" as const, title: "Codex", body, createdAt: "2026-10-07T20:10:00.000Z", relatedId: RUN, status: "success" as const },
  ]
  const kept = projectCodevalancheStudioConversationTurns({
    serverEntries: server(`${first}\n\n${second}\n\n## Changed files\n- \`a.ts\``),
    localEntries: [settledLocal],
  })
  assert.deepEqual(kept.map((turn) => turn.body), ["Read the project.", first, "the browser stopped", `${second}\n\n## Changed files\n- \`a.ts\``])
  assert.equal(kept[3]!.id, `message:desktop-run-assistant:${RUN}`, "the last piece is the persisted answer, for its footer and fork")
  assert.deepEqual(kept[3]!.steerSegment, {
    index: 1, count: 2, runLive: false, open: false, answerBody: `${first}\n\n${second}\n\n## Changed files\n- \`a.ts\``,
    start: first.length + 2, end: `${first}\n\n${second}\n\n## Changed files\n- \`a.ts\``.length,
    afterSteer: { id: STEER_1, createdAt: "2026-10-07T20:05:00.000Z" }, beforeSteer: null, takenSteerIds: [STEER_1],
  })

  // The persisted text no longer starts with the streamed words: shown whole, Q67.
  const rewritten = projectCodevalancheStudioConversationTurns({
    serverEntries: server("A different final answer."),
    localEntries: [settledLocal],
  })
  assert.deepEqual(rewritten.map((turn) => turn.body), ["Read the project.", "the browser stopped", "A different final answer."])
  assert.equal(rewritten.some((turn) => turn.steerSegment), false)
})

function stdoutEvent(seq: number, chunk: string): CodevalancheAgentEvent {
  return {
    v: 1, runId: RUN, seq, ts: "2026-10-07T20:00:00.000Z", kind: "tool.stdout", payloadV: 1,
    payload: { capabilityId: "external_agent.run", chunk },
  } as CodevalancheAgentEvent
}

function delta(text: string, itemId: string | null): string {
  return JSON.stringify({ format: "codevalanche.assistant_delta.v1", source: "codex_app_server", ...(itemId ? { itemId } : {}), text, done: false })
}

function streamInto(entryId: string) {
  const telemetry = createAgentChatHarnessTelemetry()
  let state = {
    chat: {
      runningElapsedMs: 0,
      runningStatusLabel: "",
      localEntries: [
        PROMPT,
        local({ id: entryId, role: "assistant", body: "", createdAt: "2026-10-07T20:00:01.000Z", runId: null, status: "responding" }),
      ],
    },
  } as unknown as StudioState
  const dispatched: StudioAction[] = []
  let seq = 0
  let mirrored = ""
  return {
    deliver(chunk: string) {
      const returned = applyAgentChatDesktopProtocolStreamEvent({
        conversationKey: "conversation-1",
        assistantEntryId: entryId,
        telemetry,
        event: stdoutEvent(++seq, chunk),
        getConversationChatState: () => state.chat as StudioChatState,
        dispatchChatActionForConversation: (_key, action) => {
          dispatched.push(action)
          state = studioReducer(state, action)
        },
      })
      if (returned?.text) mirrored += returned.text
    },
    entry: () => (state.chat as StudioChatState).localEntries.find((entry) => entry.id === entryId)!,
    state: () => state.chat as StudioChatState,
    dispatched,
    mirrored: () => mirrored,
  }
}

const delivered = (source: "codex_cli" | "claude_cli") =>
  `${buildCodevalancheHarnessSteerDeliveredEnvelope({ source, runId: RUN, messageId: "steer_a1", turnId: source === "codex_cli" ? "turn_1" : "session#1" })}\n`
const pickedUp = (source: "codex_cli" | "claude_cli", evidence: "native_user_message_replay" | "model_output_after_delivery") =>
  `${buildCodevalancheHarnessSteerPickedUpEnvelope({
    source, runId: RUN, messageId: "steer_a1", deliveredTurnId: "turn_1", turnId: "turn_1", sameTurn: true,
    evidence: evidence === "native_user_message_replay" ? { kind: evidence } : { kind: evidence, outputsAfterDelivery: 1 },
  })}\n`
/** Codex's echo of a steered message, as its next sampling records it (`clientId` = the Studio's id). */
const codexEcho = (clientId: string | null, itemId: string, eventType = "item/completed") => JSON.stringify({
  schema: "codevalanche.harness_semantic_event.v1", harnessId: "codex", eventType,
  raw: { type: eventType, item: { type: "userMessage", id: itemId, ...(clientId ? { clientId } : {}), content: [{ type: "text", text: "the browser stopped" }] } },
})

/**
 * Review 3 (8 Oct 2026): a steer counts where the MODEL took it in, not where
 * its bytes reached the harness. Codex records the steered `userMessage` only
 * at its next sampling; text of a new item the current sampling writes before
 * that never saw the message and must stay above it.
 */
test("item 2: Codex -- the cut follows the steer's echo, not its delivery record", () => {
  const run = streamInto("desktop-assistant-d1")
  run.deliver(delta("I found the cause", "msg_1"))
  run.deliver(delivered("codex_cli"))
  // The item the model was already writing finishes above the steer.
  run.deliver(delta(": the panel is 850 px.", "msg_1"))
  // A new item of the SAME sampling: the model has not read the message yet.
  run.deliver(delta("Checking the menu too.", "msg_2"))
  assert.equal(run.entry().steerSegments, undefined, "a delivery alone cuts nothing")
  // Its output-counted pickup is not a reading: Codex's echo is the witness.
  run.deliver(pickedUp("codex_cli", "model_output_after_delivery"))
  run.deliver(codexEcho("steer_a1", "item_user_2", "item/started"))
  run.deliver(codexEcho("steer_a1", "item_user_2", "item/completed"))
  run.deliver(delta("Yes, I will check", "msg_3"))
  run.deliver(delta(" the browser.", "msg_3"))
  const entry = run.entry()
  const before = "I found the cause: the panel is 850 px.\n\nChecking the menu too.\n\n"
  assert.equal(entry.body, `${before}Yes, I will check the browser.`, "the bytes are the stream's, unchanged")
  assert.equal(run.mirrored(), entry.body, "the lifecycle mirror still holds the same bytes")
  assert.deepEqual(entry.steerSegments, [{ steerMessageId: STEER_1, at: before.length }])
  assert.equal(run.dispatched.filter((action) => action.type === "chat/markLocalEntrySteerSegments").length, 1)

  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [...run.state().localEntries, steer(STEER_1, "the browser stopped", "2026-10-07T20:05:00.000Z")],
  })
  assert.deepEqual(turns.map((turn) => turn.body), [
    "Read the project.", "I found the cause: the panel is 850 px.\n\nChecking the menu too.", "the browser stopped", "Yes, I will check the browser.",
  ])
})

test("item 2: Codex -- an echo without a client id names the oldest delivered steer; the prompt's echo names none", () => {
  const run = streamInto("desktop-assistant-d4")
  run.deliver(codexEcho(null, "item_user_1"))
  run.deliver(delta("Reading.", "msg_1"))
  run.deliver(delivered("codex_cli"))
  run.deliver(codexEcho(null, "item_user_2"))
  run.deliver(codexEcho(null, "item_user_2", "item/started"))
  run.deliver(delta("Now the browser.", "msg_2"))
  assert.deepEqual(run.entry().steerSegments, [{ steerMessageId: STEER_1, at: "Reading.\n\n".length }])
})

test("item 2: Claude Code -- the native replay of the message is the reading", () => {
  const run = streamInto("desktop-assistant-d2")
  run.deliver(delta("Working on it.", "claude_msg_1"))
  run.deliver(delivered("claude_cli"))
  run.deliver(delta(" Still the old request.", "claude_msg_1"))
  run.deliver(pickedUp("claude_cli", "native_user_message_replay"))
  run.deliver(delta("Done with the table.", "claude_msg_2"))
  assert.deepEqual(run.entry().steerSegments, [{ steerMessageId: STEER_1, at: "Working on it. Still the old request.\n\n".length }])
})

test("item 2: Claude Code without native replay -- its pickup confirms the first new message after the delivery", () => {
  const run = streamInto("desktop-assistant-d5")
  run.deliver(delta("Working on it.", "claude_msg_1"))
  run.deliver(delivered("claude_cli"))
  run.deliver(delta(" More of the same message.", "claude_msg_1"))
  run.deliver(delta("Reading the table.", "claude_msg_2"))
  assert.equal(run.entry().steerSegments, undefined, "nothing is cut before the harness confirms the pickup")
  run.deliver(pickedUp("claude_cli", "model_output_after_delivery"))
  run.deliver(delta(" Fixed.", "claude_msg_2"))
  const entry = run.entry()
  assert.equal(entry.body, "Working on it. More of the same message.\n\nReading the table. Fixed.")
  assert.deepEqual(entry.steerSegments, [{ steerMessageId: STEER_1, at: "Working on it. More of the same message.\n\n".length }])
})

test("item 2: a steer read before any words puts the whole answer under it", () => {
  const run = streamInto("desktop-assistant-d3")
  run.deliver(delivered("codex_cli"))
  run.deliver(codexEcho("steer_a1", "item_user_2"))
  run.deliver(delta("Answering both.", "msg_1"))
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [...run.state().localEntries, steer(STEER_1, "also the table", "2026-10-07T20:00:02.000Z")],
  })
  assert.deepEqual(turns.map((turn) => turn.body), ["Read the project.", "also the table", "Answering both."])
})

test("item 2: the finished answer is the run's LAST item -- the earlier pieces stay, as the words streamed", () => {
  // Review 2: Codex keeps the last `agentMessage` as the turn's answer, Claude
  // its result; a run never ends on a body that still starts with the streamed
  // words once it wrote more than one item. (The test this replaces pinned a
  // final body "One.\n\nTwo.\n\nDone." that no harness produces.)
  const base = { chat: { localEntries: [] as StudioChatLocalEntry[] } } as unknown as StudioState
  const marked = local({
    id: "desktop-assistant-d1", role: "assistant", body: "One.\n\nTwo.\n\nThree.", createdAt: "2026-10-07T20:00:01.000Z", status: "responding",
    steerSegments: [{ steerMessageId: STEER_1, at: 6 }],
  })
  let state = studioReducer(base, { type: "chat/addLocalEntries", entries: [marked] })
  // The run ended: its final answer (the last item) replaces the streamed entry under the same id.
  state = studioReducer(state, { type: "chat/addLocalEntries", entries: [local({ id: marked.id, role: "assistant", body: "Three.", createdAt: "2026-10-07T20:09:00.000Z", status: "done", runId: RUN })] })
  const finished = (state.chat as StudioChatState).localEntries[0]!
  assert.equal(finished.body, "Three.", "the final answer itself is unchanged")
  assert.deepEqual(finished.steerSegments, [{ steerMessageId: STEER_1, at: 6 }])
  assert.equal(finished.steerSegmentLead, "One.\n\n")
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [PROMPT, finished, steer(STEER_1, "the browser stopped", "2026-10-07T20:05:00.000Z")],
  })
  // The last piece is the final answer, as for any finished run: what was
  // interim in it ("Two.") is in the run's steps, like every interim message.
  assert.deepEqual(turns.map((turn) => turn.body), ["Read the project.", "One.", "the browser stopped", "Three."])

  // A final answer that is not the stream's last item keeps no cut.
  state = studioReducer(base, { type: "chat/addLocalEntries", entries: [marked] })
  state = studioReducer(state, { type: "chat/addLocalEntries", entries: [local({ id: marked.id, role: "assistant", body: "Something else.", createdAt: "2026-10-07T20:09:00.000Z", status: "done", runId: RUN })] })
  assert.equal("steerSegments" in (state.chat as StudioChatState).localEntries[0]!, false)
  // A follow that clears the body to replay it drops marks that point at nothing.
  state = studioReducer(base, { type: "chat/addLocalEntries", entries: [marked] })
  state = studioReducer(state, { type: "chat/replaceLocalEntryBody", entryId: marked.id, text: "" })
  assert.equal("steerSegments" in (state.chat as StudioChatState).localEntries[0]!, false)
})

test("item 2: a watched run's stop rewrites its entry in place; the cut follows the trimmed words", () => {
  // `settleAgentChatWatchedRunAssistantEntry` puts `{ ...entry, body }`: the
  // spread carries the old marks, which must be re-checked against the body
  // the stop wrote (its words trimmed, the stop said under them).
  const base = { chat: { localEntries: [] as StudioChatLocalEntry[] } } as unknown as StudioState
  const watched = local({
    id: `desktop-watched-assistant-${RUN}`, role: "assistant", body: "\n\nPart A\n\nPart B", createdAt: "2026-10-07T20:00:01.000Z",
    runId: RUN, status: "responding", steerSegments: [{ steerMessageId: STEER_1, at: 10 }],
  })
  let state = studioReducer(base, { type: "chat/addLocalEntries", entries: [watched] })
  state = studioReducer(state, { type: "chat/addLocalEntries", entries: [{ ...watched, body: "Part A\n\nPart B\n\nThe run was stopped.", status: undefined }] })
  const stopped = (state.chat as StudioChatState).localEntries[0]!
  assert.deepEqual(stopped.steerSegments, [{ steerMessageId: STEER_1, at: 8 }])
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [PROMPT, stopped, steer(STEER_1, "the browser stopped", "2026-10-07T20:05:00.000Z")],
  })
  assert.deepEqual(turns.map((turn) => turn.body), ["Read the project.", "Part A", "the browser stopped", "Part B\n\nThe run was stopped."])
})
