import assert from "node:assert/strict"
import test from "node:test"

import { projectCodevalancheStudioConversationTurns } from "../app/studio/_components/containers/codevalancheStudioConversationProjection.ts"

/**
 * The owner, 2026-09-04: "mesajul meu … apare dedesubt iar agentul care se
 * gandeste este deasupra mesajului meu" — the agent above the person who
 * prompted it. Two clocks write these rows and the host's persisted pair
 * shares one timestamp to the millisecond (the user message inherits the
 * assistant's finish time when the queue request carried no submittedAt), so
 * a plain time sort is free to invert an exchange with only one true order.
 */

function serverEntry(input: {
  id: string
  kind: "user" | "agent"
  body: string
  createdAt: string
  relatedId?: string | null
}) {
  return {
    id: input.id,
    kind: input.kind,
    title: input.kind === "user" ? "Prompt" : "Agent",
    body: input.body,
    createdAt: input.createdAt,
    relatedId: input.relatedId ?? null,
    status: null,
  } as never
}

function localEntry(input: {
  id: string
  role: "user" | "assistant"
  body: string
  createdAt: string
  runId?: string | null
  status?: string
}) {
  return {
    id: input.id,
    role: input.role,
    title: input.role === "user" ? "You" : "Agent",
    body: input.body,
    createdAt: input.createdAt,
    modelId: "claude:claude-sonnet-5",
    runId: input.runId ?? null,
    status: input.status ?? "done",
    assistantTechnicalStatus: null,
  } as never
}

test("the persisted pair keeps prompt before answer even when both carry one timestamp", () => {
  // Exactly the owner's ledger: `desktop-run-user:<runId>` and
  // `desktop-run-assistant:<runId>` written together at the run's finish time.
  const at = "2026-09-04T05:52:57.686Z"
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [
      serverEntry({ id: "message:desktop-run-assistant:run_294", kind: "agent", body: "answer", createdAt: at, relatedId: "run_294" }),
      serverEntry({ id: "message:desktop-run-user:run_294", kind: "user", body: "prompt", createdAt: at, relatedId: "run_294" }),
    ],
    localEntries: [],
  })
  assert.deepEqual(turns.map((turn) => turn.role), ["user", "assistant"])
  assert.deepEqual(turns.map((turn) => turn.body), ["prompt", "answer"])
})

test("a thinking assistant never rises above the prompt that started its run", () => {
  // The browser stamps the optimistic assistant when the request leaves; a
  // clock that runs behind the draft's own stamp used to lift it above.
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [
      localEntry({ id: "desktop-assistant-d1", role: "assistant", body: "", createdAt: "2026-09-04T05:52:29.000Z", runId: "run_300", status: "thinking" }),
      localEntry({ id: "desktop-user-d1", role: "user", body: "prompt", createdAt: "2026-09-04T05:52:30.000Z", runId: "run_300" }),
    ],
  })
  assert.deepEqual(turns.map((turn) => turn.role), ["user", "assistant"])
})

test("runs stay in the order they happened, anchored at their earliest row", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [
      serverEntry({ id: "message:desktop-run-user:run_a", kind: "user", body: "first prompt", createdAt: "2026-09-04T05:50:00.000Z", relatedId: "run_a" }),
      serverEntry({ id: "message:desktop-run-assistant:run_a", kind: "agent", body: "first answer", createdAt: "2026-09-04T05:53:00.000Z", relatedId: "run_a" }),
      serverEntry({ id: "message:desktop-run-user:run_b", kind: "user", body: "second prompt", createdAt: "2026-09-04T05:54:00.000Z", relatedId: "run_b" }),
      serverEntry({ id: "message:desktop-run-assistant:run_b", kind: "agent", body: "second answer", createdAt: "2026-09-04T05:54:00.000Z", relatedId: "run_b" }),
    ],
    localEntries: [],
  })
  assert.deepEqual(turns.map((turn) => turn.body), ["first prompt", "first answer", "second prompt", "second answer"])
})

test("a run's rows never interleave with a later run's, whatever the clocks say", () => {
  // The second run's optimistic prompt is stamped by the browser BEFORE the
  // first run's answer is stamped by the host. Grouping by run keeps the two
  // exchanges whole instead of shuffling one into the other.
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [
      serverEntry({ id: "message:desktop-run-user:run_a", kind: "user", body: "first prompt", createdAt: "2026-09-04T05:50:00.000Z", relatedId: "run_a" }),
      serverEntry({ id: "message:desktop-run-assistant:run_a", kind: "agent", body: "first answer", createdAt: "2026-09-04T05:55:00.000Z", relatedId: "run_a" }),
    ],
    localEntries: [
      localEntry({ id: "desktop-user-d2", role: "user", body: "second prompt", createdAt: "2026-09-04T05:52:00.000Z", runId: "run_b" }),
      localEntry({ id: "desktop-assistant-d2", role: "assistant", body: "", createdAt: "2026-09-04T05:52:00.000Z", runId: "run_b", status: "thinking" }),
    ],
  })
  assert.deepEqual(turns.map((turn) => turn.body), ["first prompt", "first answer", "second prompt", ""])
})

test("turns with no run keep their own time and their insertion order", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [
      serverEntry({ id: "message:m2", kind: "agent", body: "later", createdAt: "2026-09-04T06:00:00.000Z" }),
      serverEntry({ id: "message:m1", kind: "user", body: "earlier", createdAt: "2026-09-04T05:00:00.000Z" }),
    ],
    localEntries: [],
  })
  assert.deepEqual(turns.map((turn) => turn.body), ["earlier", "later"])
})

test("a peer message published during a recipient run appears before its answer", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [
      serverEntry({ id: "message:desktop-run-user:recipient", kind: "user", body: "recipient prompt", createdAt: "2026-09-04T05:50:00.000Z", relatedId: "recipient" }),
      serverEntry({ id: "message:agent-coordination:delivery-1", kind: "agent", body: "peer message", createdAt: "2026-09-04T05:51:00.000Z" }),
      serverEntry({ id: "message:desktop-run-assistant:recipient", kind: "agent", body: "recipient answer", createdAt: "2026-09-04T05:52:00.000Z", relatedId: "recipient" }),
    ],
    localEntries: [],
  })
  assert.deepEqual(turns.map((turn) => turn.body), ["recipient prompt", "peer message", "recipient answer"])
})

test("a queued prompt does not take a peer message from the run still answering", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [
      serverEntry({ id: "message:desktop-run-user:run_a", kind: "user", body: "A prompt", createdAt: "2026-09-04T10:00:00.000Z", relatedId: "run_a" }),
      serverEntry({ id: "message:desktop-run-user:run_b", kind: "user", body: "B queued prompt", createdAt: "2026-09-04T10:01:00.000Z", relatedId: "run_b" }),
      serverEntry({ id: "message:agent-coordination:delivery-2", kind: "agent", body: "peer to A", createdAt: "2026-09-04T10:02:00.000Z" }),
      serverEntry({ id: "message:desktop-run-assistant:run_a", kind: "agent", body: "A answer", createdAt: "2026-09-04T10:03:00.000Z", relatedId: "run_a" }),
      serverEntry({ id: "message:desktop-run-assistant:run_b", kind: "agent", body: "B answer", createdAt: "2026-09-04T10:04:00.000Z", relatedId: "run_b" }),
    ],
    localEntries: [],
  })
  assert.deepEqual(turns.map((turn) => turn.body), ["A prompt", "peer to A", "A answer", "B queued prompt", "B answer"])
})

test("first turn of a new conversation: the prompt stays above the live answer once the admitted prompt is read", async () => {
  // Installed 0.2.8756, 4 Oct 2026 (GPT-6 Luna and Gemma local): the first
  // turn of a conversation started from "New task" streamed its narration
  // ABOVE the prompt, with "Working · N steps" under it; follow-ups and the
  // settled history were in order.
  //
  // What the panel holds at that moment, built by the same code that builds it:
  // - the run lifecycle's own pair (`buildAgentChatDesktopProtocolInitialEntries`):
  //   the prompt, stamped when Enter was pressed, bound to the run once its id
  //   is known (`recordStartedServerRun`), and the live answer, stamped just
  //   before the run was requested and NOT bound to any run while it streams;
  // - the server's copy of the admitted prompt. A first turn moves to the
  //   conversation it created right after admission, so that route reads the
  //   conversation mid-run; a direct (unqueued) run stamps this row with the
  //   run's own `run.started` time (`_runtimeTranscript.ts`), which the server
  //   wrote after the browser had already stamped the live answer.
  const { buildAgentChatDesktopProtocolEntryIds, buildAgentChatDesktopProtocolInitialEntries } =
    await import("../app/studio/_components/containers/agentChatDesktopProtocolLifecycle.ts")
  const { buildCodevalancheStudioPendingPromptEntry, isCodevalancheStudioPendingPromptRepresented, projectCodevalancheStudioConversationReadModel } =
    await import("../app/studio/_components/containers/codevalancheStudioConversationProjection.ts")
  const runId = "run_first_turn"
  const draft = {
    id: "draft_first_turn",
    conversationId: "conversation_new",
    body: "find where the login form validates the email",
    createdAt: "2026-10-04T09:00:00.000Z",
    attachments: [],
    modelId: "codex:gpt-6-luna",
    reasoningEffort: null,
    mode: "chat",
  } as never
  const entryIds = buildAgentChatDesktopProtocolEntryIds("draft_first_turn")
  const initialEntries = buildAgentChatDesktopProtocolInitialEntries({ draft, entryIds, assistantCreatedAt: "2026-10-04T09:00:00.900Z" })
  const localEntries = initialEntries.map((entry) => entry.role === "user"
    ? { ...entry, runId }
    : { ...entry, status: "responding" as const, body: "I'll search for the login form first." })
  const serverEntries = [{
    id: `message:desktop-run-user:${runId}`,
    kind: "user",
    title: "Prompt",
    body: "find where the login form validates the email",
    createdAt: "2026-10-04T09:00:01.250Z",
    relatedId: runId,
    status: null,
  }] as never[]
  const pendingInput = {
    isRunningAgent: true,
    pendingPrompt: "find where the login form validates the email",
    pendingPromptCreatedAt: "2026-10-04T09:00:00.000Z",
    pendingPromptAttachments: [],
    desktopAgentProjection: { runId, status: "running_external_agent" },
    selectedChatModel: { id: "codex:gpt-6-luna" },
  }
  const pendingPromptEntry = buildCodevalancheStudioPendingPromptEntry(pendingInput, localEntries, "You")
  const readModel = projectCodevalancheStudioConversationReadModel({ serverEntries, localEntries, pendingPromptEntry })

  assert.deepEqual(readModel.turns.map((turn) => turn.role), ["user", "assistant"],
    "the prompt that started the run is above that run's live answer")
  assert.equal(readModel.turns[1]!.liveStatus, "responding")
  assert.equal(isCodevalancheStudioPendingPromptRepresented({
    turns: readModel.turns,
    prompt: pendingInput.pendingPrompt,
    createdAt: pendingInput.pendingPromptCreatedAt,
    runId: pendingPromptEntry?.runId,
  }), true, "the prompt is drawn once, in the transcript, not again as a pending bubble")
})
