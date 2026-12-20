import assert from "node:assert/strict"
import test from "node:test"

import {
  deriveChatMessageStatusPresentation,
  isAgentRunRepresentedInConversation,
} from "../../app/studio/_components/chatTimelineModel.ts"
import {
  resolveCodevalancheStudioConversationAssistantRun,
  resolveCodevalancheStudioConversationModelFallback,
  resolveCodevalancheStudioLocalAssistantRun,
} from "../../app/studio/_components/codevalancheStudioChatPanelModel.ts"
import type { CodevalancheWorkspaceConversationReport } from "../../lib/codevalanche/workspace/workspaceSchemas.ts"

type ConversationEntry = CodevalancheWorkspaceConversationReport["entries"][number]

test("latest run detection matches canonical agent-loop entry id", () => {
  assert.equal(
    isAgentRunRepresentedInConversation([
      conversationEntry({ id: "agent-loop:run_1", relatedId: "run_1" }),
    ], "run_1"),
    true,
  )
})

test("latest run detection also matches relatedId to avoid duplicate latest-run cards", () => {
  assert.equal(
    isAgentRunRepresentedInConversation([
      conversationEntry({ id: "activity:event_1", relatedId: "run_1" }),
    ], "run_1"),
    true,
  )
})

test("latest run detection never treats message prose as run identity", () => {
  assert.equal(
    isAgentRunRepresentedInConversation([
      conversationEntry({
        id: "activity:event_1",
        relatedId: null,
        body: "Agent loop run_1 completed without file changes.",
      }),
    ], "run_1"),
    false,
  )
})

test("latest run detection ignores unrelated entries", () => {
  assert.equal(
    isAgentRunRepresentedInConversation([
      conversationEntry({ id: "agent-loop:run_2", relatedId: "run_2" }),
    ], "run_1"),
    false,
  )
})

test("local assistant rows bind desktop run metadata only by their exact run id", () => {
  const resolved = resolveCodevalancheStudioLocalAssistantRun({
    localEntry: { runId: "native-run-2" } as never,
    workspaceRuns: [{ id: "native-run-1" }] as never,
    desktopRunHistory: [{
      runId: "native-run-2",
      durationMs: 4_200,
      status: "finished",
      tasks: [{ id: "task-1" }],
    }] as never,
  })

  assert.deepEqual(resolved.agentRun, {
    id: "native-run-2",
    durationMs: 4_200,
    status: "finished",
    tasks: [{ id: "task-1" }],
  })
  assert.equal(resolved.workspaceRun, null)
})

test("local assistant rows never borrow a desktop run from another id", () => {
  const resolved = resolveCodevalancheStudioLocalAssistantRun({
    localEntry: { runId: "native-run-2" } as never,
    workspaceRuns: [],
    desktopRunHistory: [{
      runId: "native-run-1",
      durationMs: 4_200,
      status: "finished",
    }] as never,
  })

  assert.equal(resolved.agentRun, null)
  assert.equal(resolved.workspaceRun, null)
})

test("durable native assistant rows retain their exact completed run duration", () => {
  const resolved = resolveCodevalancheStudioConversationAssistantRun({
    entry: { id: "message:answer", relatedId: "native-run-2" },
    workspaceRuns: [],
    desktopRunHistory: [{
      runId: "native-run-2",
      durationMs: 4_200,
      status: "completed",
      tasks: [{ id: "task-1" }],
    }] as never,
  })

  assert.deepEqual(resolved.agentRun, {
    id: "native-run-2",
    durationMs: 4_200,
    status: "completed",
    tasks: [{ id: "task-1" }],
  })
  assert.equal(resolved.workspaceRun, null)
})

test("conversation navigation never falls back to the model selected in the source conversation", () => {
  const gpt = "openai:gpt-5.6-sol"
  const claude = "anthropic:claude-5.5"
  // Q22: the seed a brand-new draft opens on is the last model the person
  // chose anywhere (the project's own preference is no longer consulted).
  const lastChosen = { modelId: gpt, reasoningEffort: "medium" as const }
  const savedConversationA = { modelId: gpt, reasoningEffort: "medium" as const }
  const savedConversationB = { modelId: claude, reasoningEffort: "high" as const }

  // A → B → A reads each durable conversation record.  No active/source
  // selection is an input to the resolver, so it cannot bleed across rows.
  assert.deepEqual(resolveCodevalancheStudioConversationModelFallback({
    isDraftConversation: false,
    conversationModelId: savedConversationA.modelId,
    conversationReasoningEffort: savedConversationA.reasoningEffort,
    lastChosenModelPreference: lastChosen,
  }), { ...savedConversationA, replacesRestoredDraftModel: false })
  assert.deepEqual(resolveCodevalancheStudioConversationModelFallback({
    isDraftConversation: false,
    conversationModelId: savedConversationB.modelId,
    conversationReasoningEffort: savedConversationB.reasoningEffort,
    lastChosenModelPreference: lastChosen,
  }), { ...savedConversationB, replacesRestoredDraftModel: false })
  assert.deepEqual(resolveCodevalancheStudioConversationModelFallback({
    isDraftConversation: false,
    conversationModelId: savedConversationA.modelId,
    conversationReasoningEffort: savedConversationA.reasoningEffort,
    lastChosenModelPreference: lastChosen,
  }), { ...savedConversationA, replacesRestoredDraftModel: false })

  // Reload repeats the same durable B projection, while only a brand-new
  // draft may seed itself from the last model chosen.
  assert.deepEqual(resolveCodevalancheStudioConversationModelFallback({
    isDraftConversation: false,
    conversationModelId: savedConversationB.modelId,
    conversationReasoningEffort: savedConversationB.reasoningEffort,
    lastChosenModelPreference: lastChosen,
  }), { ...savedConversationB, replacesRestoredDraftModel: false })

  assert.deepEqual(resolveCodevalancheStudioConversationModelFallback({
    isDraftConversation: true,
    conversationModelId: "",
    conversationReasoningEffort: null,
    lastChosenModelPreference: lastChosen,
  }), { ...lastChosen, replacesRestoredDraftModel: false })
})

test("assistant status stays non-terminal without a canonical verdict", () => {
  const presentation = deriveChatMessageStatusPresentation({
    role: "assistant",
    body: "I fixed the runtime error and added a regression test.",
    isStreaming: false,
  })

  assert.equal(presentation.status, null)
  assert.equal(presentation.label, "")
})

test("assistant terminal status comes from the canonical verdict", () => {
  assert.deepEqual(deriveChatMessageStatusPresentation({
    role: "assistant",
    body: "Finished.",
    terminalVerdict: "success",
  }), {
    status: "done",
    label: "Done",
    description: "The response is complete.",
  })
  assert.deepEqual(deriveChatMessageStatusPresentation({
    role: "assistant",
    body: "Finished with caveats.",
    terminalVerdict: "warning",
  }), {
    status: "done",
    label: "Completed with warnings",
    description: "The response completed with warnings.",
  })
  const presentation = deriveChatMessageStatusPresentation({
    role: "assistant",
    body: "I stopped safely.",
    terminalVerdict: "blocked",
    errorMessage: "Action failed before applying edits.",
  })

  assert.equal(presentation.status, "error")
  assert.equal(presentation.label, "Blocked")
  assert.match(presentation.description, /Action failed/)

  assert.equal(deriveChatMessageStatusPresentation({
    role: "assistant",
    body: "Finished with caveats.",
    explicitStatus: "done",
    terminalVerdict: "warning",
  }).label, "Completed with warnings")
})

test("assistant streaming prose is responding, not fabricated tool execution", () => {
  assert.equal(deriveChatMessageStatusPresentation({
    role: "assistant",
    body: "",
    isStreaming: true,
  }).status, "thinking")
  assert.equal(deriveChatMessageStatusPresentation({
    role: "assistant",
    body: "Reading files...",
    isStreaming: true,
  }).status, "responding")
})

function conversationEntry(
  overrides: Partial<ConversationEntry> = {},
): ConversationEntry {
  return {
    id: "entry_1",
    kind: "agent",
    title: "Audited agent loop",
    body: "Done.",
    status: "success",
    changedPaths: [],
    changedFiles: [],
    changedFileDiffs: [],
    coordinationFileDiffs: [],
    relatedId: null,
    createdAt: "2026-05-17T10:00:00.000Z",
    ...overrides,
  }
}
