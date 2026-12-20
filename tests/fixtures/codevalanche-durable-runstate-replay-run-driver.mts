/**
 * Shared driver for the run-state / replay characterization tests.
 *
 * It drives a REAL createCodevalancheAgentRunOwner over a REAL
 * createJsonlCodevalancheAgentEventStore in a temp directory. Nothing here is a
 * hand-written event array: every event the characterization tests fold was
 * produced by the shipped owner writing to the shipped durable log.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import type {
  CodevalancheAgentEvent,
  CodevalancheAgentProviderRequest,
  CodevalancheAgentProviderResult,
  CodevalancheAgentRunState,
} from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { createJsonlCodevalancheAgentEventStore } from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import {
  createCodevalancheAgentRunOwner,
  createFakeCodevalancheAgentFsWriteFileProvider,
  type CodevalancheAgentProviderExecutor,
} from "../../lib/agent/codevalancheAgentRunOwner.ts"

export function tempLogRoot(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codevalanche-runstate-replay-${label}-`))
}

export function deterministicClock() {
  let tick = 0
  return () => {
    const value = tick++
    const minutes = String(Math.floor(value / 60)).padStart(2, "0")
    const seconds = String(value % 60).padStart(2, "0")
    return `2026-06-03T12:${minutes}:${seconds}.000Z`
  }
}

export function deterministicId() {
  const counts = new Map<string, number>()
  return (prefix: string) => {
    const next = (counts.get(prefix) || 0) + 1
    counts.set(prefix, next)
    return `${prefix}_${next}`
  }
}

/** terminal.exec provider that streams through the owner's emitter. */
export const streamingTerminalProvider: CodevalancheAgentProviderExecutor = {
  id: "stream-term",
  transport: "in_process",
  async execute(): Promise<CodevalancheAgentProviderResult> {
    return { ok: true, output: { exitCode: 0 } }
  },
  async executeStreaming(_request, emit): Promise<CodevalancheAgentProviderResult> {
    emit.started()
    emit.stdout("hello ")
    emit.stdout("world")
    emit.stderr("a warning")
    emit.evidence({ kind: "command_output", content: "the command produced output" })
    emit.exited(0)
    return { ok: true, output: { exitCode: 0, stdout: "hello world", stderr: "a warning" } }
  },
}

/**
 * fs.read_file provider that interrupts with an ask-user-question on its first
 * invocation and answers normally on the resume invocation.
 */
export function createAskingProvider(): CodevalancheAgentProviderExecutor {
  let invocations = 0
  return {
    id: "asker",
    transport: "in_process",
    async execute(request: CodevalancheAgentProviderRequest): Promise<CodevalancheAgentProviderResult> {
      invocations += 1
      if (invocations === 1) {
        return {
          ok: true,
          output: { pending: true },
          interruption: {
            kind: "ask_user_question",
            request: {
              requestId: "question_1",
              questions: [{
                id: "which_file",
                prompt: "Which file should I read?",
                header: "File",
                multiSelect: false,
                allowOther: false,
                options: [
                  { id: "page", label: "app/page.tsx" },
                  { id: "layout", label: "app/layout.tsx" },
                ],
              }],
            },
          },
        }
      }
      return {
        ok: true,
        output: {
          relativePath: "app/page.tsx",
          content: "resumed content",
          encoding: "utf8",
          capability: request.capabilityId,
        },
      }
    },
  }
}

export type Checkpoint = {
  label: string
  eventCount: number
  state: CodevalancheAgentRunState
}

export type CanonicalRun = {
  runId: string
  checkpoints: Checkpoint[]
  liveEvents: CodevalancheAgentEvent[]
}

/**
 * The exact kinds the canonical run emits, in order. Pinned so that a change in
 * what the owner emits is a loud failure rather than a silently weaker corpus.
 */
export const CANONICAL_RUN_EVENT_KINDS: readonly string[] = [
  "run.started",
  "tool.requested",
  "approval.requested",
  "approval.granted",
  "tool.started",
  "tool.resolved",
  "evidence.added",
  "budget.updated",
  "external_diff.decision_requested",
  "external_diff.decided",
  "claim.waived",
  "tool.requested",
  "approval.requested",
  "approval.granted",
  "tool.started",
  "tool.stdout",
  "tool.stdout",
  "tool.stderr",
  "evidence.added",
  "tool.exited",
  "tool.resolved",
  "tool.requested",
  "tool.started",
  "user_question.requested",
  "user_question.answered",
  "user_question.resume_started",
  "tool.resolved",
  "run.finished",
]

/**
 * Drives one real run and returns every intermediate live state together with
 * the number of durable events that existed when it was observed.
 */
export async function driveCanonicalRun(rootDir: string): Promise<CanonicalRun> {
  const store = createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: "2026-06-03T12:00:00.000Z" })
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: {
      "local-fs": createFakeCodevalancheAgentFsWriteFileProvider({ id: "local-fs", transport: "in_process" }),
      "stream-term": streamingTerminalProvider,
      asker: createAskingProvider(),
    },
    now: deterministicClock(),
    newId: deterministicId(),
  })
  const checkpoints: Checkpoint[] = []
  const capture = (label: string, state: CodevalancheAgentRunState) => {
    checkpoints.push({ label, eventCount: owner.events().length, state })
    return state
  }

  capture("start", owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    goal: {
      id: "goal_1",
      objective: "characterize replay",
      conversationId: "conversation_1",
      statusAtStart: "active",
      evidencePolicyVersion: 1,
    },
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  }))
  const runId = owner.events()[0]?.runId
  assert.ok(runId, "the run must have an id")

  capture("write requested", owner.requestTool({
    capabilityId: "fs.write_file",
    providerId: "local-fs",
    toolCallId: "tool_write",
    toolInput: { relativePath: "app/page.tsx", content: "new" },
    cancelPolicy: "reversible",
  }))
  capture("write awaits approval", await owner.runNextActions())
  const writeApproval = owner.events().find((event) => event.kind === "approval.requested")
  assert.ok(writeApproval)
  capture("write approved", owner.grantApproval({
    approvalId: (writeApproval.payload as { approvalId: string }).approvalId,
    scope: "fs.write",
    grant: "auto",
  }))
  capture("write executed", await owner.runNextActions())

  capture("evidence", owner.recordEvidence({
    toolCallId: "tool_write",
    capabilityId: "fs.write_file",
    providerId: "local-fs",
    kind: "summary",
    content: "wrote app/page.tsx",
  }))
  capture("budget", owner.recordBudgetUpdated({
    budgetId: "tokens",
    metric: "tokens",
    current: 1_200,
    limit: 10_000,
    severity: "info",
  }))
  capture("external diff requested", owner.recordExternalDiffDecisionRequested({
    approvalId: "external_diff_1",
    toolCallId: "tool_write",
    artifactId: "artifact_1",
    decision: "apply",
    worktreePath: null,
    changedPaths: ["app/page.tsx"],
    diffSha256: null,
  }))
  capture("external diff decided", owner.recordExternalDiffDecided({
    approvalId: "external_diff_1",
    toolCallId: "tool_write",
    artifactId: "artifact_1",
    decision: "apply",
    worktreePath: null,
    changedPaths: ["app/page.tsx"],
    diffSha256: null,
    result: "applied",
    applied: true,
    disposedSandbox: true,
  }))
  capture("claim waived", owner.recordClaimWaived({
    claimId: "verification_command",
    reason: "Operator accepted an external verification packet for this run.",
    actor: { id: "local-user", kind: "local_user" },
    createdAt: "2026-07-03T10:00:00.000Z",
  }))

  capture("terminal requested", owner.requestTool({
    capabilityId: "terminal.exec",
    providerId: "stream-term",
    toolCallId: "tool_term",
    toolInput: { command: "echo", args: ["hi"] },
  }))
  capture("terminal awaits approval", await owner.runNextActions())
  const terminalApproval = owner.events().filter((event) => event.kind === "approval.requested").at(-1)
  assert.ok(terminalApproval)
  capture("terminal approved", owner.grantApproval({
    approvalId: (terminalApproval.payload as { approvalId: string }).approvalId,
    scope: "terminal.exec",
    grant: "auto",
  }))
  capture("terminal streamed", await owner.runNextActions())

  capture("read requested", owner.requestTool({
    capabilityId: "fs.read_file",
    providerId: "asker",
    toolCallId: "tool_read",
    toolInput: { relativePath: "app/page.tsx" },
  }))
  capture("question asked", await owner.runNextActions())
  capture("question answered", owner.answerUserQuestion({
    requestId: "question_1",
    answers: { which_file: { selectedOptionIds: ["page"] } },
  }))
  capture("question resumed", await owner.runNextActions())
  capture("finished", owner.finishRun())

  return { runId, checkpoints, liveEvents: owner.events() }
}
