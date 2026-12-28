import assert from "node:assert/strict"
import test from "node:test"

import { engineRunState } from "./_helpers/engineRunStates.mts"
import type { CodevalancheAgentEvent } from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  buildCodevalancheAgentStudioProjection,
} from "../lib/agent/codevalancheAgentStudioProjection.ts"

test("Studio replays pre-rename Codex telemetry from the durable event JSON", () => {
  const legacyOutput = JSON.parse(JSON.stringify({
    worktreePath: "C:/repo/.codex-run/external-agent/run_legacy",
    exitCode: 0,
    evidenceCount: 1,
    capabilityManifest: {
      format: "creator.external_agent.capability_manifest.v1",
      providerId: "external-agent",
      modelId: "codex:gpt-5.4",
    },
    codex: {
      format: "creator.codex_cli.run_telemetry.v1",
      runtime: "app-server",
      threadId: "thread_legacy",
      usage: {
        input_tokens: 10,
        cached_input_tokens: 2,
        output_tokens: 4,
        reasoning_output_tokens: 1,
      },
      usageProjection: {
        format: "creator.codex_cli.usage_projection.v1",
        providerSnapshotScope: "thread_cumulative",
        runScope: "turn",
        status: "exact",
        basis: "new_thread_snapshot",
        usage: {
          input_tokens: 10,
          cached_input_tokens: 2,
          output_tokens: 4,
          reasoning_output_tokens: 1,
        },
      },
      contextWindow: {
        format: "creator.codex_app_server.context_window.v1",
        status: "exact",
        source: "thread_token_usage_last",
        selectedModelId: "codex:gpt-5.4",
        connectionId: "0123456789abcdef0123456789abcdef",
        threadId: "thread_legacy",
        turnId: "turn_legacy",
        activeContextTokens: 12,
        modelContextWindowTokens: 128_000,
      },
      eventCounts: { "thread.started": 1, "turn.completed": 1 },
      itemCounts: { command_execution: 1 },
    },
  }))
  const events: CodevalancheAgentEvent[] = [
    {
      v: 1,
      runId: "run_legacy",
      seq: 1,
      ts: "2026-08-27T00:00:00.000Z",
      kind: "run.started",
      payloadV: 1,
      payload: {
        actor: { id: "local-user", kind: "local_user" },
        workspace: { id: "workspace_legacy", rootRef: "local:C:/repo" },
        engine: {
          selectedModelId: "codex:gpt-5.4",
          source: "manual",
          reasoningEffort: "high",
        },
        permissionSnapshot: [],
      },
    },
    {
      v: 1,
      runId: "run_legacy",
      seq: 2,
      ts: "2026-08-27T00:00:01.000Z",
      kind: "tool.requested",
      payloadV: 1,
      payload: {
        toolCallId: "external_legacy",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        input: {},
        cancelPolicy: "boundary_only",
      },
    },
    {
      v: 1,
      runId: "run_legacy",
      seq: 3,
      ts: "2026-08-27T00:00:02.000Z",
      kind: "tool.resolved",
      payloadV: 1,
      payload: {
        toolCallId: "external_legacy",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        output: legacyOutput,
      },
    },
  ]
  const projection = buildCodevalancheAgentStudioProjection({ state: engineRunState(events) })

  assert.equal(projection.codex?.threadId, "thread_legacy")
  assert.deepEqual(projection.codex?.usage, {
    input_tokens: 10,
    cached_input_tokens: 2,
    output_tokens: 4,
    reasoning_output_tokens: 1,
  })
  assert.equal(projection.codex?.usageProjection?.format, "codevalanche.codex_cli.usage_projection.v1")
  assert.equal(projection.codex?.contextWindow?.format, "codevalanche.codex_app_server.context_window.v1")
})
