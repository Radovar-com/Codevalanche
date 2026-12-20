import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheConversationContentProjection } from "../lib/codevalanche/workspace/conversationContentProjection.ts"
import type {
  CodevalancheConversationAcceptedTurn,
  CodevalancheConversationTurnLedgerSnapshot,
} from "../lib/codevalanche/workspace/conversationTurnLedgerContract.ts"
import type { CodevalancheWorkspaceConversationMessage } from "../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import type {
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceAssistantTurn,
} from "../lib/codevalanche/workspace/workspaceSchemas.ts"

const TENANT_ID = "tenant-projection"
const WORKSPACE_ID = "workspace-projection"
const CONVERSATION_ID = "conversation-projection"
const AT = "2026-07-13T00:00:00.000Z"

test("canonical accepted run mirrors stay visible and do not perturb the external epoch", () => {
  const accepted = acceptedTurn("run-accepted", "driver-accepted")
  const run = agentRun("run-accepted", { driverRunId: "driver-accepted" })
  const messages = [
    persistedMessage(accepted.userMessage.id, "user", accepted.userMessage.body, {
      runId: null,
      modelId: "claude:claude-sonnet-5",
    }),
    persistedMessage(accepted.userMessage.id, "user", accepted.userMessage.body, {
      runId: accepted.runId,
      modelId: "claude:claude-sonnet-5",
    }),
    persistedMessage(accepted.assistantMessage.id, "assistant", accepted.assistantMessage.body, {
      runId: accepted.runId,
      modelId: "claude:claude-sonnet-5",
    }),
  ]
  const baseline = project({ canonical: snapshot([accepted]) })
  const projected = project({ canonical: snapshot([accepted]), messages, runs: [run] })

  assert.deepEqual(projected.visibleAgentLoopRuns.map((item) => item.id), [accepted.runId])
  assert.deepEqual(projected.visiblePersistedMessages.map((item) => item.id).sort(), [
    accepted.userMessage.id,
    accepted.assistantMessage.id,
  ].sort())
  assert.equal(projected.externalConversationEpoch, baseline.externalConversationEpoch)
  const afterDeletingPersistedMirrors = project({ canonical: snapshot([accepted]), runs: [run] })
  assert.equal(
    afterDeletingPersistedMirrors.externalConversationEpoch,
    projected.externalConversationEpoch,
  )

  const forgedMirror = project({
    canonical: snapshot([accepted]),
    messages: [{ ...messages[1]!, body: "body not accepted by the canonical ledger" }],
    runs: [run],
  })
  assert.notEqual(forgedMirror.externalConversationEpoch, baseline.externalConversationEpoch)

  for (const regeneratedMetadata of [
    { ...messages[1]!, id: "persisted-id" },
    { ...messages[1]!, createdAt: "2026-07-13T00:00:01.000Z" },
  ]) {
    assert.equal(
      project({ canonical: snapshot([accepted]), messages: [regeneratedMetadata], runs: [run] })
        .externalConversationEpoch,
      baseline.externalConversationEpoch,
    )
  }

  for (const tampered of [
    { ...messages[1]!, role: "assistant" as const },
    { ...messages[1]!, modelId: "zai:glm-5.2" },
  ]) {
    assert.notEqual(
      project({ canonical: snapshot([accepted]), messages: [tampered], runs: [run] })
        .externalConversationEpoch,
      baseline.externalConversationEpoch,
    )
  }
})

test("persisted canonical mirrors keep the external epoch stable when storage metadata is regenerated", () => {
  const accepted = acceptedTurn("run-semantic-mirror", "driver-semantic-mirror")
  const run = agentRun(accepted.runId, { driverRunId: accepted.driverRunId })
  const baseline = project({ canonical: snapshot([accepted]), runs: [run] })
  const regeneratedMirrors = [
    persistedMessage("persisted-user-id", "user", accepted.userMessage.body, {
      runId: accepted.runId,
      modelId: accepted.executed.selectedModelId,
      createdAt: "2026-07-13T00:00:03.000Z",
    }),
    persistedMessage("persisted-assistant-id", "assistant", accepted.assistantMessage.body, {
      runId: accepted.runId,
      modelId: accepted.executed.executedModelId,
      runStatus: accepted.executed.terminalStatus,
      createdAt: "2026-07-13T00:00:04.000Z",
    }),
  ]

  const projected = project({
    canonical: snapshot([accepted]),
    messages: regeneratedMirrors,
    runs: [run],
  })

  assert.equal(projected.externalConversationEpoch, baseline.externalConversationEpoch)
  assert.deepEqual(projected.visiblePersistedMessages.map((message) => message.id), [
    "persisted-user-id",
    "persisted-assistant-id",
  ])

  for (const tampered of [
    { ...regeneratedMirrors[0]!, body: "body not accepted by the canonical ledger" },
    { ...regeneratedMirrors[0]!, role: "assistant" as const },
    { ...regeneratedMirrors[0]!, modelId: "zai:glm-5.2" },
    { ...regeneratedMirrors[1]!, runStatus: "failed" as const },
    { ...regeneratedMirrors[0]!, runId: "run-unaccepted" },
  ]) {
    assert.notEqual(
      project({ canonical: snapshot([accepted]), messages: [tampered], runs: [run] })
        .externalConversationEpoch,
      baseline.externalConversationEpoch,
    )
  }
})

test("a desktop run with one terminal timestamp keeps its user prompt before its assistant reply", () => {
  const runId = "run-52"
  const projected = project({
    canonical: snapshot([]),
    messages: [
      persistedMessage(`desktop-run-user:${runId}`, "user", "Run the project", {
        runId,
        createdAt: AT,
      }),
      persistedMessage(`desktop-run-assistant:${runId}`, "assistant", "The project is running.", {
        runId,
        createdAt: AT,
      }),
    ],
  })

  assert.deepEqual(
    projected.visiblePersistedMessages.map((message) => message.role),
    ["user", "assistant"],
  )
})

test("coordinated runs require an exact canonical driver binding and fail closed when evidence is absent", () => {
  const exact = acceptedTurn("run-coordinated", "driver-good")
  const wrongDriverRun = agentRun("run-coordinated", { driverRunId: "driver-wrong" })
  const legacyRun = agentRun("run-legacy")
  const linkedMessage = persistedMessage(
    "assistant-coordinated",
    "assistant",
    "unaccepted answer",
    { runId: "run-coordinated" },
  )

  for (const canonicalEvidence of [
    { state: "missing" as const },
    { state: "unavailable" as const },
    { state: "available" as const, snapshot: snapshot([exact]) },
  ]) {
    const projected = buildCodevalancheConversationContentProjection({
      tenantId: TENANT_ID,
      workspaceId: WORKSPACE_ID,
      conversationId: CONVERSATION_ID,
      persistedMessages: [linkedMessage],
      assistantTurns: [],
      agentLoopRuns: [wrongDriverRun, legacyRun],
      canonicalEvidence,
    })
    assert.deepEqual(projected.visibleAgentLoopRuns.map((run) => run.id), ["run-legacy"])
    assert.deepEqual(projected.visiblePersistedMessages, [])
  }

  const exactProjection = project({ canonical: snapshot([exact]), runs: [
    agentRun("run-coordinated", { driverRunId: "driver-good" }),
    legacyRun,
  ] })
  assert.deepEqual(exactProjection.visibleAgentLoopRuns.map((run) => run.id), [
    "run-coordinated",
    "run-legacy",
  ])
  const baseline = project({ canonical: snapshot([]) })
  const ghostOnly = project({
    canonical: snapshot([]),
    runs: [agentRun("run-ghost", { driverRunId: "driver-ghost" })],
    messages: [persistedMessage("ghost-message", "assistant", "ghost", { runId: "run-ghost" })],
  })
  assert.equal(ghostOnly.externalConversationEpoch, baseline.externalConversationEpoch)
})

test("quick, local, desktop, preview, and generic history all change the provider-neutral epoch", () => {
  const baseline = project({ canonical: snapshot([]) }).externalConversationEpoch
  const cases = [
    project({ canonical: snapshot([]), messages: [
      persistedMessage("quick-message", "user", "quick chat", { modelId: "claude:claude-sonnet-5" }),
    ] }),
    project({ canonical: snapshot([]), assistantTurns: [
      assistantTurn("local-turn", { modelId: "local:qwen", summary: "local answer" }),
    ] }),
    project({ canonical: snapshot([]), messages: [
      persistedMessage("desktop-message", "assistant", "desktop protocol answer", {
        modelId: "claude:claude-sonnet-5",
        runId: "desktop-run-1",
      }),
    ] }),
    project({ canonical: snapshot([]), runs: [
      agentRun("preview-run", { modelId: "zai:glm-5.2", mode: "evaluate", summary: "preview observed" }),
    ] }),
    project({ canonical: snapshot([]), messages: [
      persistedMessage("generic-message", "assistant", "generic message", { modelId: "openai:gpt-5.5" }),
    ] }),
  ]
  for (const candidate of cases) assert.notEqual(candidate.externalConversationEpoch, baseline)
  assert.equal(new Set(cases.map((candidate) => candidate.externalConversationEpoch)).size, cases.length)
})

test("delete, regenerate, model switch, and lane switch each rotate the external epoch", () => {
  const originalMessage = persistedMessage("mutable-message", "user", "original body", {
    modelId: "claude:claude-sonnet-5",
  })
  const original = project({ canonical: snapshot([]), messages: [originalMessage] })
  const deleted = project({ canonical: snapshot([]) })
  const regenerated = project({
    canonical: snapshot([]),
    messages: [{ ...originalMessage, body: "regenerated body" }],
  })
  const switchedModel = project({
    canonical: snapshot([]),
    messages: [{ ...originalMessage, modelId: "zai:glm-5.2" }],
  })
  const switchedLane = project({
    canonical: snapshot([]),
    assistantTurns: [assistantTurn("mutable-message", {
      modelId: originalMessage.modelId,
      prompt: originalMessage.body,
    })],
  })

  for (const candidate of [deleted, regenerated, switchedModel, switchedLane]) {
    assert.notEqual(candidate.externalConversationEpoch, original.externalConversationEpoch)
  }
})

test("mismatched ledger identity is unavailable evidence and cannot reveal a coordinated run", () => {
  const mismatched = snapshot([acceptedTurn("run-mismatch", "driver-mismatch")])
  mismatched.identity = { ...mismatched.identity, workspaceId: "other-workspace" }
  const projected = project({
    canonical: mismatched,
    runs: [agentRun("run-mismatch", { driverRunId: "driver-mismatch" })],
  })
  assert.equal(projected.canonicalEvidenceState, "unavailable")
  assert.deepEqual(projected.visibleAgentLoopRuns, [])
})

function project(input: {
  canonical: CodevalancheConversationTurnLedgerSnapshot
  messages?: CodevalancheWorkspaceConversationMessage[]
  assistantTurns?: CodevalancheWorkspaceAssistantTurn[]
  runs?: CodevalancheWorkspaceAgentLoopRun[]
}) {
  return buildCodevalancheConversationContentProjection({
    tenantId: TENANT_ID,
    workspaceId: WORKSPACE_ID,
    conversationId: CONVERSATION_ID,
    persistedMessages: input.messages ?? [],
    assistantTurns: input.assistantTurns ?? [],
    agentLoopRuns: input.runs ?? [],
    canonicalEvidence: { state: "available", snapshot: input.canonical },
  })
}

function snapshot(acceptedTurns: CodevalancheConversationAcceptedTurn[]): CodevalancheConversationTurnLedgerSnapshot {
  return {
    identity: {
      tenantId: TENANT_ID,
      workspaceId: WORKSPACE_ID,
      conversationId: CONVERSATION_ID,
    },
    identityHash: "a".repeat(64),
    branchAnchor: null,
    journalRevision: acceptedTurns.length,
    journalDigest: acceptedTurns.length > 0 ? "b".repeat(64) : null,
    headWatermark: acceptedTurns.at(-1)?.watermark ?? null,
    activeReservation: null,
    acceptedTurns,
    repairedTornTail: false,
  }
}

function acceptedTurn(runId: string, driverRunId: string): CodevalancheConversationAcceptedTurn {
  return {
    revision: 1,
    watermark: `ctw1:1:${"c".repeat(64)}`,
    parentWatermark: null,
    reservationId: `reservation-${runId}`,
    driverRunId,
    runId,
    turnKey: driverRunId,
    acceptedAt: AT,
    userMessage: { id: `user-${runId}`, body: "canonical user", createdAt: AT },
    assistantMessage: { id: `assistant-${runId}`, body: "canonical assistant", createdAt: AT },
    replayFacts: [],
    hashes: {
      userMessageHash: "d".repeat(64),
      assistantMessageHash: "e".repeat(64),
      contextHash: "f".repeat(64),
      toolResultHash: null,
    },
    executed: {
      providerId: "anthropic-cli",
      selectedModelId: "claude:claude-sonnet-5",
      executedModelId: "claude:claude-sonnet-5",
      reasoningEffort: "extra_high",
      requestedMode: "chat",
      resolvedMode: "chat",
      startedAt: AT,
      completedAt: AT,
      terminalStatus: "completed",
      fallbackUsed: false,
      responseContract: null,
    },
    providerOpaqueReference: null,
  }
}

function persistedMessage(
  id: string,
  role: "user" | "assistant",
  body: string,
  overrides: Partial<CodevalancheWorkspaceConversationMessage> = {},
): CodevalancheWorkspaceConversationMessage {
  return {
    id,
    conversationId: CONVERSATION_ID,
    role,
    title: role === "user" ? "Prompt" : "Answer",
    body,
    createdAt: AT,
    modelId: "",
    runId: null,
    originConversationId: null,
    runStatus: null,
    ...overrides,
  }
}

function assistantTurn(
  id: string,
  overrides: Partial<CodevalancheWorkspaceAssistantTurn> = {},
): CodevalancheWorkspaceAssistantTurn {
  return {
    id,
    conversationId: CONVERSATION_ID,
    prompt: "assistant prompt",
    summary: "assistant answer",
    changedPaths: [],
    fileChanges: [],
    modelId: "claude:claude-sonnet-5",
    fallbackUsed: false,
    createdAt: AT,
    ...overrides,
  }
}

function agentRun(
  id: string,
  overrides: Record<string, unknown> = {},
): CodevalancheWorkspaceAgentLoopRun {
  return {
    id,
    workspaceId: WORKSPACE_ID,
    conversationId: CONVERSATION_ID,
    prompt: "agent prompt",
    summary: "agent answer",
    status: "completed",
    modelId: "claude:claude-sonnet-5",
    reasoningEffort: "extra_high",
    fallbackUsed: false,
    mode: "chat",
    modeResolution: { requestedMode: "chat", effectiveMode: "chat" },
    changedPaths: [],
    steps: [],
    plan: {},
    verification: {},
    claimVerdict: {},
    qualityFollowUp: {},
    runtimeDiagnostics: {},
    promptContext: {},
    readiness: {},
    startedAt: AT,
    completedAt: AT,
    durationMs: 0,
    ...overrides,
  } as unknown as CodevalancheWorkspaceAgentLoopRun
}
