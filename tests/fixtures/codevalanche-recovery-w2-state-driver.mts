/**
 * Drives REAL runs into the three durable shapes W2 introduced, then kills the
 * writer the way SIGKILL does: by walking away mid-sequence and reopening the
 * log from a second runtime instance.
 *
 * Nothing here hand-writes a run state or an event. Every shape below is
 * produced by the shipped run owner, through the shipped emitter, into the
 * shipped JSONL log:
 *
 *   pending native approval  -- the harness asked for a permission while its
 *                               `external_agent.run` tool call was still
 *                               running (W2-A04/H48). The run reads
 *                               `waiting_approval`.
 *   settled-but-unfinished   -- `external_diff.decided` landed and the process
 *                               died before `finish_run` (W2-H51's two-step
 *                               settle in `finishExternalAgentConversationIfSettled`).
 *   held background wait     -- the model ended its turn and the provider is
 *                               inside the bounded wait for a background task
 *                               notification (W2-A04/H52).
 *
 * The restart sweep is the SHIPPED one
 * (`reconcileCodevalancheAgentApiRuntimeInterruptedRuns`), run against a second
 * runtime identity with no live worker -- exactly what a relaunched desktop
 * process does.
 */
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
import {
  reconcileCodevalancheAgentApiRuntimeInterruptedRuns,
  type CodevalancheAgentApiRuntimeDeps,
} from "../../lib/agent/codevalancheAgentApiRuntime.ts"
import { buildCodevalancheHarnessBackgroundWorkEnvelope } from "../../lib/agent/codevalancheAgentHarnessTelemetry.ts"

export const EXTERNAL_AGENT_CAPABILITY = "external_agent.run"

type RuntimeIdentity = { readonly ownerId: string; readonly runtimeInstanceId: string }

const FIRST_RUNTIME: RuntimeIdentity = {
  ownerId: "codevalanche-agent-run-owner",
  runtimeInstanceId: "33333333-3333-4333-8333-333333333333",
} as const

export const RESTART_RUNTIME: RuntimeIdentity = {
  ownerId: "codevalanche-agent-run-owner",
  runtimeInstanceId: "44444444-4444-4444-8444-444444444444",
} as const

export function tempW2RunLogRoot(label: string): string {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `codevalanche-recovery-w2-${label}-`))
}

function deterministicIds() {
  const counts = new Map<string, number>()
  return (prefix: string) => {
    const next = (counts.get(prefix) || 0) + 1
    counts.set(prefix, next)
    return `${prefix}_${next}`
  }
}

export function replayFromDisk(rootDir: string, runId: string): CodevalancheAgentRunState {
  const reopened = createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: "ignored-for-existing-log" })
  return replayCodevalancheAgentRun(reopened.list(runId))
}

function openStore(rootDir: string, createdAt = "2026-09-14T12:00:00.000Z") {
  return createJsonlCodevalancheAgentEventStore({ rootDir, createdAt })
}

function startOwner(input: {
  rootDir: string
  runtimeIdentity: RuntimeIdentity
  providers: Record<string, CodevalancheAgentProviderExecutor>
  createdAt?: string
}) {
  return createCodevalancheAgentRunOwner({
    store: openStore(input.rootDir, input.createdAt),
    providers: input.providers,
    now: () => "2026-09-14T12:00:00.000Z",
    newId: deterministicIds(),
    runtimeIdentity: input.runtimeIdentity,
  })
}

function seedRun(owner: ReturnType<typeof startOwner>, runId: string, workspaceRoot: string) {
  owner.startRun({
    runId,
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: `local:${workspaceRoot}`, conversationId: "conversation_1" },
    engine: { selectedModelId: "claude:claude-haiku-4-5", source: "manual" },
    permissionMode: "ask",
    permissionSnapshot: [
      { scope: "fs.read", grant: "auto", boundary: "run" },
      { scope: "fs.write", grant: "auto", boundary: "run" },
    ],
  })
}

/**
 * The shipped restart sweep, against a second runtime identity and no live
 * worker. This is the ONLY reconciliation a relaunched app performs.
 */
export async function sweepAfterRestart(rootDir: string, runId?: string, workerActive = false,
  persistence: Pick<CodevalancheAgentApiRuntimeDeps, "persistRecoveredRunConversation" | "hasPersistedRecoveredRunConversation"> = {},
): Promise<void> {
  const deps: CodevalancheAgentApiRuntimeDeps = {
    store: openStore(rootDir, "ignored-for-existing-log"),
    runtimeTruth: { truthMode: "durable", eventLogRootConfigured: true },
    providers: {},
    now: () => "2026-09-14T12:05:00.000Z",
    newId: deterministicIds(),
    runtimeIdentity: RESTART_RUNTIME,
    isRunWorkerActive: () => workerActive,
    ...persistence,
  }
  await reconcileCodevalancheAgentApiRuntimeInterruptedRuns(deps, runId)
}

/**
 * A native harness asked for a permission mid-turn and the process was killed
 * while the card was on screen: `approval.requested` is the last event, the
 * `external_agent.run` tool call is still `running`, the run is
 * `waiting_approval`.
 */
export async function driveRunKilledWithNativeApprovalPending(
  rootDir: string,
): Promise<{ runId: string; state: CodevalancheAgentRunState }> {
  const runId = "run_killed_approval_pending"
  const provider: CodevalancheAgentProviderExecutor = {
    id: "external-agent",
    transport: "in_process",
    execute(): Promise<CodevalancheAgentProviderResult> {
      return new Promise(() => {})
    },
    executeStreaming(_request, emit): Promise<CodevalancheAgentProviderResult> {
      emit.started()
      emit.approvalRequested({
        approvalId: "approval_native_1",
        scope: "terminal.exec",
        reason: "The harness asked to run a shell command.",
        nativeRequest: {
          harnessId: "claude-code",
          method: "Bash",
          title: "Run development server",
          commandPreview: "npm run dev",
        },
      })
      // The user never answered: the process died with the card up.
      return new Promise(() => {})
    },
  }
  const owner = startOwner({ rootDir, runtimeIdentity: FIRST_RUNTIME, providers: { "external-agent": provider } })
  seedRun(owner, runId, "/tmp/project")
  owner.requestTool({
    capabilityId: EXTERNAL_AGENT_CAPABILITY,
    providerId: "external-agent",
    toolCallId: "tool_approval_turn",
    toolInput: { workspaceRoot: "/tmp/project", prompt: "start the app", selectedModelId: "claude:claude-haiku-4-5" },
  })
  void owner.runNextActions()
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))

  return { runId, state: replayFromDisk(rootDir, runId) }
}

/**
 * W2-H51's settle is two durable writes: `external_diff.decided`, then
 * `finish_run`. This is the window between them.
 */
export async function driveRunKilledAfterExternalDiffDecided(
  rootDir: string,
): Promise<{ runId: string; state: CodevalancheAgentRunState }> {
  const runId = "run_killed_after_diff_decided"
  const unifiedDiff = [
    "diff --git a/app/page.tsx b/app/page.tsx",
    "--- a/app/page.tsx",
    "+++ b/app/page.tsx",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "",
  ].join("\n")
  const provider: CodevalancheAgentProviderExecutor = {
    id: "external-agent",
    transport: "in_process",
    async execute(): Promise<CodevalancheAgentProviderResult> {
      return {
        ok: true,
        output: {
          worktreePath: "/tmp/project",
          exitCode: 0,
          assistantMessage: "Renamed the heading.",
          diffArtifact: {
            artifactId: "artifact_1",
            format: "unified_diff",
            content: unifiedDiff,
          },
          evidenceCount: 0,
        },
      }
    },
  }
  const owner = startOwner({ rootDir, runtimeIdentity: FIRST_RUNTIME, providers: { "external-agent": provider } })
  seedRun(owner, runId, "/tmp/project")
  owner.requestTool({
    capabilityId: EXTERNAL_AGENT_CAPABILITY,
    providerId: "external-agent",
    toolCallId: "tool_diff_turn",
    toolInput: { workspaceRoot: "/tmp/project", prompt: "rename the heading", selectedModelId: "claude:claude-haiku-4-5" },
  })
  await owner.runNextActions()
  // Step 1 of the settle. Step 2 (`finish_run`) is the write the kill ate.
  owner.recordExternalDiffDecided({
    approvalId: "external_diff_tool_diff_turn",
    toolCallId: "tool_diff_turn",
    artifactId: "artifact_1",
    decision: "approve",
    worktreePath: "/tmp/project",
    changedPaths: ["app/page.tsx"],
    diffSha256: "0".repeat(64),
    result: "applied",
    applied: true,
    disposedSandbox: false,
  })

  return { runId, state: replayFromDisk(rootDir, runId) }
}

/**
 * The model ended its turn at `end_turn` and the provider is inside the bounded
 * wait for a background task notification (W2-A04/H52). The tool call is still
 * running; the only record of the background work is the harness envelope on
 * stdout.
 */
export async function driveRunKilledDuringHeldBackgroundWait(
  rootDir: string,
): Promise<{ runId: string; state: CodevalancheAgentRunState }> {
  const runId = "run_killed_while_held"
  const provider: CodevalancheAgentProviderExecutor = {
    id: "external-agent",
    transport: "in_process",
    execute(): Promise<CodevalancheAgentProviderResult> {
      return new Promise(() => {})
    },
    executeStreaming(_request, emit): Promise<CodevalancheAgentProviderResult> {
      emit.started()
      emit.stdout(buildCodevalancheHarnessBackgroundWorkEnvelope({
        source: "claude_cli",
        state: "held",
        taskCount: 1,
        tasks: [{ id: "bg_1", description: "node server.mjs" }],
      }))
      return new Promise(() => {})
    },
  }
  const owner = startOwner({ rootDir, runtimeIdentity: FIRST_RUNTIME, providers: { "external-agent": provider } })
  seedRun(owner, runId, "/tmp/project")
  owner.requestTool({
    capabilityId: EXTERNAL_AGENT_CAPABILITY,
    providerId: "external-agent",
    toolCallId: "tool_held_turn",
    toolInput: { workspaceRoot: "/tmp/project", prompt: "start the app", selectedModelId: "claude:claude-haiku-4-5" },
  })
  void owner.runNextActions()
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))

  return { runId, state: replayFromDisk(rootDir, runId) }
}
