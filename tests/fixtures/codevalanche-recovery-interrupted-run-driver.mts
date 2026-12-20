/**
 * Drives REAL runs through the shipped run owner into a REAL durable JSONL
 * event log, then replays them the way a relaunched app would.
 *
 * Nothing here hand-writes a run state. Every state the report tests consume
 * was produced by the shipped owner and read back off the disk, so a report
 * that passes against these fixtures is a report that works against the log
 * the product actually writes.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { createJsonlCodevalancheAgentEventStore } from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import {
  replayCodevalancheAgentRun,
  type CodevalancheAgentProviderResult,
  type CodevalancheAgentRunState,
} from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  createCodevalancheAgentRunOwner,
  type CodevalancheAgentProviderExecutor,
} from "../../lib/agent/codevalancheAgentRunOwner.ts"

export const EXTERNAL_AGENT_CAPABILITY = "external_agent.run"

type RuntimeIdentity = { readonly ownerId: string; readonly runtimeInstanceId: string }

const FIRST_RUNTIME: RuntimeIdentity = {
  ownerId: "codevalanche-agent-run-owner",
  runtimeInstanceId: "11111111-1111-4111-8111-111111111111",
} as const

const SECOND_RUNTIME: RuntimeIdentity = {
  ownerId: "codevalanche-agent-run-owner",
  runtimeInstanceId: "22222222-2222-4222-8222-222222222222",
} as const

export function tempRunLogRoot(label: string): string {
  // realpath first: the durable event log refuses a root that resolves through
  // a symlink, and macOS hands out /var/folders/... which is a link into
  // /private/var. Without this the fixture fails on the guard, not the feature.
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `codevalanche-recovery-run-${label}-`))
}

function deterministicIds() {
  const counts = new Map<string, number>()
  return (prefix: string) => {
    const next = (counts.get(prefix) || 0) + 1
    counts.set(prefix, next)
    return `${prefix}_${next}`
  }
}

/** Never returns: models a provider whose process was killed before it answered. */
function neverSettlingProvider(id: string): CodevalancheAgentProviderExecutor {
  return {
    id,
    transport: "in_process",
    execute(): Promise<CodevalancheAgentProviderResult> {
      return new Promise(() => {})
    },
  }
}

function settlingProvider(id: string): CodevalancheAgentProviderExecutor {
  return {
    id,
    transport: "in_process",
    async execute(): Promise<CodevalancheAgentProviderResult> {
      return {
        ok: true,
        output: { worktreePath: "/tmp/wt", exitCode: 0, diffArtifact: null, evidenceCount: 0 },
      }
    },
  }
}

/** Replays the durable log from a brand-new store handle, as a relaunch does. */
export function replayFromDisk(rootDir: string, runId: string): CodevalancheAgentRunState {
  const reopened = createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: "ignored-for-existing-log" })
  return replayCodevalancheAgentRun(reopened.list(runId))
}

function startOwner(input: {
  rootDir: string
  runtimeIdentity: RuntimeIdentity
  providers: Record<string, CodevalancheAgentProviderExecutor>
  createdAt?: string
}) {
  const store = createJsonlCodevalancheAgentEventStore({
    rootDir: input.rootDir,
    createdAt: input.createdAt ?? "2026-08-24T12:00:00.000Z",
  })
  return createCodevalancheAgentRunOwner({
    store,
    providers: input.providers,
    now: () => "2026-08-24T12:00:00.000Z",
    newId: deterministicIds(),
    runtimeIdentity: input.runtimeIdentity,
  })
}

function seedRun(owner: ReturnType<typeof startOwner>, runId: string) {
  owner.startRun({
    runId,
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:/tmp/project", conversationId: "conversation_1" },
    engine: { selectedModelId: "claude:claude-sonnet-4-5", source: "manual" },
    permissionMode: "ask",
    permissionSnapshot: [
      { scope: "fs.read", grant: "auto", boundary: "run" },
      { scope: "fs.write", grant: "auto", boundary: "run" },
    ],
  })
}

/**
 * A run whose provider never answered, killed while the tool was running.
 * The durable log ends with `tool.started` and no outcome for it.
 */
export async function driveRunKilledMidTool(rootDir: string): Promise<{ runId: string; state: CodevalancheAgentRunState }> {
  const runId = "run_killed_mid_tool"
  const owner = startOwner({
    rootDir,
    runtimeIdentity: FIRST_RUNTIME,
    providers: { "external-agent": neverSettlingProvider("external-agent") },
  })
  seedRun(owner, runId)
  owner.requestTool({
    capabilityId: EXTERNAL_AGENT_CAPABILITY,
    providerId: "external-agent",
    toolCallId: "tool_hung",
    toolInput: { workspaceRoot: "/tmp/project", prompt: "do the thing", selectedModelId: "claude:claude-sonnet-4-5" },
  })
  // Kick the executor and walk away without awaiting it: the tool.started event
  // lands, the outcome never does. That is exactly the shape a SIGKILL leaves.
  void owner.runNextActions()
  await new Promise((resolve) => setImmediate(resolve))

  const state = replayFromDisk(rootDir, runId)
  assert.equal(state.status, "running", "the killed run must still read as running in the durable log")
  assert.equal(state.toolCalls.find((call) => call.toolCallId === "tool_hung")?.status, "running")
  return { runId, state }
}

/**
 * The same run after a relaunch reconciles it: a new runtime instance observes
 * the orphaned tool call and records that it was interrupted, without assuming
 * it either succeeded or failed.
 */
export async function driveRunReconciledAfterRestart(
  rootDir: string,
): Promise<{ runId: string; state: CodevalancheAgentRunState }> {
  const { runId } = await driveRunKilledMidTool(rootDir)
  const restarted = startOwner({
    rootDir,
    runtimeIdentity: SECOND_RUNTIME,
    providers: { "external-agent": settlingProvider("external-agent") },
    createdAt: "ignored-for-existing-log",
  })
  // The owner is per-run: a fresh instance has to bind to the surviving run
  // before it can say anything about it. Without this, reconcile silently sees
  // an idle run and does nothing -- which is what the first draft of this
  // fixture hit, and why the restart path is exercised through the real
  // resumeRun door rather than by poking the owner's internals.
  restarted.resumeRun(runId)
  const reconciled = restarted.reconcileInterruptedExternalAgentRun({ workerActive: false })
  assert.equal(reconciled.status, "interrupted", "a restart with no live worker must mark the run interrupted")

  const state = replayFromDisk(rootDir, runId)
  assert.equal(state.status, "interrupted")
  assert.equal(state.toolCalls.find((call) => call.toolCallId === "tool_hung")?.status, "needs_verification")
  return { runId, state }
}

/** A run that completed one tool and then finished cleanly. */
export async function driveFinishedRun(rootDir: string): Promise<{ runId: string; state: CodevalancheAgentRunState }> {
  const runId = "run_finished"
  const owner = startOwner({
    rootDir,
    runtimeIdentity: FIRST_RUNTIME,
    providers: { "external-agent": settlingProvider("external-agent") },
  })
  seedRun(owner, runId)
  owner.requestTool({
    capabilityId: EXTERNAL_AGENT_CAPABILITY,
    providerId: "external-agent",
    toolCallId: "tool_done",
    toolInput: { workspaceRoot: "/tmp/project", prompt: "do the thing", selectedModelId: "claude:claude-sonnet-4-5" },
  })
  await owner.runNextActions()
  owner.finishRun()

  const state = replayFromDisk(rootDir, runId)
  assert.equal(state.status, "finished")
  return { runId, state }
}

/**
 * A run that got one tool done before the crash took the second one with it.
 * This is the case the report has to describe honestly: one finished, one
 * unknown, and it must not round the unknown up to finished.
 */
export async function driveRunWithOneDoneOneInFlight(
  rootDir: string,
): Promise<{ runId: string; state: CodevalancheAgentRunState }> {
  const runId = "run_mixed"
  let calls = 0
  const provider: CodevalancheAgentProviderExecutor = {
    id: "external-agent",
    transport: "in_process",
    execute(): Promise<CodevalancheAgentProviderResult> {
      calls += 1
      if (calls === 1) {
        return Promise.resolve({
          ok: true,
          output: { worktreePath: "/tmp/wt", exitCode: 0, diffArtifact: null, evidenceCount: 0 },
        })
      }
      return new Promise(() => {})
    },
  }
  const owner = startOwner({ rootDir, runtimeIdentity: FIRST_RUNTIME, providers: { "external-agent": provider } })
  seedRun(owner, runId)
  owner.requestTool({
    capabilityId: EXTERNAL_AGENT_CAPABILITY,
    providerId: "external-agent",
    toolCallId: "tool_first",
    toolInput: { workspaceRoot: "/tmp/project", prompt: "step one", selectedModelId: "claude:claude-sonnet-4-5" },
  })
  await owner.runNextActions()
  owner.requestTool({
    capabilityId: EXTERNAL_AGENT_CAPABILITY,
    providerId: "external-agent",
    toolCallId: "tool_second",
    toolInput: { workspaceRoot: "/tmp/project", prompt: "step two", selectedModelId: "claude:claude-sonnet-4-5" },
  })
  void owner.runNextActions()
  await new Promise((resolve) => setImmediate(resolve))

  const state = replayFromDisk(rootDir, runId)
  assert.equal(state.toolCalls.find((call) => call.toolCallId === "tool_first")?.status, "resolved")
  assert.equal(state.toolCalls.find((call) => call.toolCallId === "tool_second")?.status, "running")
  return { runId, state }
}
