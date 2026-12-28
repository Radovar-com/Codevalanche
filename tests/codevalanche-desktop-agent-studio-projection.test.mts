import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  buildCodevalancheAgentStudioProofCard,
  buildCodevalancheAgentStudioProjection,
  buildCodevalancheAgentStudioRunHistory,
  buildCodevalancheAgentStudioTimeline,
  extractChangedPathsFromUnifiedDiff,
  redactCodevalancheAgentStudioProjectionText,
} from "../lib/agent/codevalancheAgentStudioProjection.ts"
import { describeCodevalancheRunFileSafety } from "../app/studio/_components/codevalancheResponseTimelineModel.ts"
import { formatCodevalancheAgentUserFacingError } from "../lib/agent/codevalancheAgentErrorPresentation.ts"
import { buildCodevalancheRecoveryReport } from "../lib/codevalanche/workspace/recoveryReport.ts"
import type {
  CodevalancheAgentEvent,
  CodevalancheAgentRunState,
} from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import { createEmptyCodevalancheChatKernelState } from "../lib/agent/codevalancheAgentRunStateHelpers.ts"
import { engineRunState } from "./_helpers/engineRunStates.mts"

test("interrupted recovery projection exposes the confirmed and uncertain actions without calling it failed", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_recovery",
    status: "interrupted",
    recovery: {
      interruptedAt: "2026-08-20T10:00:00.000Z",
      uncertainToolCallId: "tool_uncertain",
      lastConfirmedToolCallId: "tool_confirmed",
      verification: "required",
      lastDecision: null,
    },
  }
  const projection = buildCodevalancheAgentStudioProjection({ state })
  assert.equal(projection.status, "interrupted")
  assert.equal(projection.failedReason, null)
  assert.equal(projection.recovery?.lastConfirmedToolCallId, "tool_confirmed")
  assert.equal(projection.recovery?.uncertainToolCallId, "tool_uncertain")
  assert.match(projection.summary, /needs verification/i)
})

test("buildCodevalancheAgentStudioProjection reports pending remote execute approval", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "waiting_approval",
    pendingApprovalIds: ["approval_remote_execute_1"],
  }
  const events: CodevalancheAgentEvent[] = [
    event("run_1", 1, "approval.requested", {
      approvalId: "approval_remote_execute_1",
      scope: "remote.execute",
      grant: "ask",
      boundary: "run",
    }),
  ]

  const projection = buildCodevalancheAgentStudioProjection({ state, events })

  assert.equal(projection.status, "waiting_remote_approval")
  assert.equal(projection.timeline.length, 1)
  assert.equal(projection.timeline[0]?.label, "Approval requested")
  assert.deepEqual(projection.pendingRemoteApproval, {
    approvalId: "approval_remote_execute_1",
    scope: "remote.execute",
    expectedRequestEventRef: "native-request:run_1:1",
    expectedRequestRevision: 1,
  })
  assert.equal(projection.summary, "Codevalanche needs permission to continue.")
})

test("buildCodevalancheAgentStudioProjection exposes an exact redacted MCP approval", () => {
  const riskKey = `mcp.call:v1:${"a".repeat(64)}`
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_mcp_1",
    status: "waiting_approval",
    pendingApprovalIds: ["approval_plugin_execute_1"],
    toolCalls: [{
      toolCallId: "tool_mcp_1",
      capabilityId: "mcp.call",
      providerId: "mcp-client",
      status: "requested",
      cancelPolicy: "non_cancelable_after_start",
      input: {
        serverId: "docs",
        toolName: "search",
        schemaRevision: "b".repeat(64),
        discoveryLeaseId: "lease-redacted-from-ui",
        arguments: { query: "OPENAI_API_KEY=sk-secret123456" },
      },
      stdout: [],
      stderr: [],
    }],
  }
  const events: CodevalancheAgentEvent[] = [
    event("run_mcp_1", 1, "approval.requested", {
      approvalId: "approval_plugin_execute_1",
      scope: "plugin.execute",
      grant: "ask",
      boundary: "run",
      toolCallId: "tool_mcp_1",
      capabilityId: "mcp.call",
      providerId: "mcp-client",
      riskKey,
    }),
  ]

  const projection = buildCodevalancheAgentStudioProjection({ state, events })

  assert.deepEqual(projection.pendingApproval, {
    approvalId: "approval_plugin_execute_1",
    scope: "plugin.execute",
    expectedRequestEventRef: "native-request:run_mcp_1:1",
    expectedRequestRevision: 1,
    commandPreview: null,
    cwd: null,
    timeoutMs: null,
    capabilityId: "mcp.call",
    riskKey,
    mcpServerId: "docs",
    mcpToolName: "search",
  })
  assert.doesNotMatch(JSON.stringify(projection.pendingApproval), /sk-secret|lease-redacted/)
})

test("buildCodevalancheAgentStudioProjection exposes the latest sanitized plan proposal", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "waiting_approval",
    pendingApprovalIds: ["approval_remote_execute_1"],
    planProposals: [
      {
        planId: "plan_1",
        providerId: "local-planner",
        goal: "Use OPENAI_API_KEY=sk-secret123456",
        summary: "Review, run, verify, approve",
        steps: [
          {
            id: "step_1",
            title: "Inspect workspace",
            description: "Read files before writing",
            suggestedCapabilityId: "fs.read_file",
          },
          { id: "step_2", title: "Verify result", input: { fixture: "raw-step-input" } },
        ],
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.planProposal?.planId, "plan_1")
  assert.equal(projection.planProposal?.summary, "Review, run, verify, approve")
  assert.equal(projection.planProposal?.steps[0]?.title, "Inspect workspace")
  assert.deepEqual(projection.planProposal?.steps[1], {
    id: "step_2", title: "Verify result", description: null, suggestedCapabilityId: null,
  })
  const types = readFileSync(new URL("../lib/agent/codevalancheAgentStudioProjectionTypes.ts", import.meta.url), "utf8")
  assert.match(types, /CodevalancheAgentStudioPlanProposal = Pick<\s*CodevalancheAgentPlanProposedPayload,\s*"planId" \| "providerId" \| "goal" \| "summary"/)
  assert.match(types, /steps: Array<Pick<CodevalancheAgentPlanStep, "id" \| "title">/)
  assert.doesNotMatch(JSON.stringify(projection.planProposal), /sk-secret123456/)
  assert.match(projection.planProposal?.goal || "", /\[REDACTED\]/)
})

test("buildCodevalancheAgentStudioTimeline summarizes events and redacts secrets", () => {
  const events: CodevalancheAgentEvent[] = [
    event("run_1", 1, "run.started", {
      workspace: { id: "desktop-workspace", rootRef: "local:C:/repo" },
      engine: { selectedModelId: "creator-local:llama3", source: "manual" },
    }),
    event("run_1", 2, "tool.started", {
      toolCallId: "terminal_1",
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
    }),
    event("run_1", 3, "tool.stdout", {
      toolCallId: "terminal_1",
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
      chunk: "OPENAI_API_KEY=sk-secret123456 should never render",
    }),
    event("run_1", 4, "tool.resolved", {
      toolCallId: "terminal_1",
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
      output: {},
    }),
  ]

  const timeline = buildCodevalancheAgentStudioTimeline(events)

  assert.deepEqual(timeline.map((item) => item.label), [
    "Run started",
    "Engine selected",
    "Action started",
    "Output received",
    "Action completed",
  ])
  assert.equal(timeline[1]?.detail, "creator-local:llama3 (manual)")
  assert.equal(timeline[2]?.tone, "running")
  assert.equal(timeline[4]?.tone, "info")
  assert.doesNotMatch(JSON.stringify(timeline), /sk-secret123456/)
  assert.match(JSON.stringify(timeline), /\[REDACTED\]/)
  assert.doesNotMatch(JSON.stringify(timeline), /Tool output|Tool started|Tool resolved|External agent|Diff decision requested/)
})

test("finished lifecycle and bare resolved tools are not rendered as proof success", () => {
  const timeline = buildCodevalancheAgentStudioTimeline([
    event("run_1", 1, "run.started", {
      workspace: { id: "desktop-workspace", rootRef: "local:C:/repo" },
    }),
    event("run_1", 2, "tool.resolved", {
      toolCallId: "tool_1",
      capabilityId: "fs.read_file",
      providerId: "local-fs",
      output: {},
    }),
    event("run_1", 3, "run.finished", { reason: "completed" }),
  ])

  assert.deepEqual(timeline.map((item) => item.tone), ["info", "info", "info"])
  assert.equal(timeline.some((item) => item.tone === "success"), false)
})

test("retired Codex buffered provider output is generic evidence, never proof success", () => {
  const timeline = buildCodevalancheAgentStudioTimeline([
    event("run_1", 1, "evidence.added", {
      content: JSON.stringify({
        format: "codevalanche.codex_sdk.buffered_result.v1",
        itemCount: 2,
        usage: { output_tokens: 9 },
      }),
    }),
  ])

  assert.equal(timeline[0]?.label, "Evidence captured")
  assert.equal(timeline[0]?.tone, "info")
})

test("native attachment delivery evidence projects usage without content leakage", () => {
  const timeline = buildCodevalancheAgentStudioTimeline([
    event("run_1", 1, "evidence.added", {
      content: JSON.stringify({
        format: "codevalanche.native_attachments.delivered.v1",
        count: 3,
        totalBytes: 155_648,
        files: [
          { fileName: "brief.pdf", mimeType: "application/pdf", sizeBytes: 84_213, kind: "document" },
          { fileName: "shot.png", mimeType: "image/png", sizeBytes: 2_048, kind: "image" },
          { fileName: "API_KEY=sk-abcdef123456 notes.md", mimeType: "text/markdown", sizeBytes: 69_387, kind: "document" },
        ],
      }),
    }),
  ])

  assert.equal(timeline[0]?.label, "Attachments delivered")
  assert.match(timeline[0]?.detail || "", /3 attachment/)
  assert.match(timeline[0]?.detail || "", /155\.6 kB/, "a file size reads in decimal units, as on the attachment chip")
  assert.match(timeline[0]?.detail || "", /brief\.pdf \(application\/pdf\)/)
  assert.match(timeline[0]?.detail || "", /shot\.png \(image\/png\)/)
  assert.equal(timeline[0]?.tone, "info")
  assert.doesNotMatch(timeline[0]?.detail || "", /sk-abcdef123456/, "secret-like names never render")
  assert.doesNotMatch(timeline[0]?.detail || "", /contentBase64|\.creator\//, "no bytes and no internal paths render")
})

test("proof card treats claim waiver as replayed policy, not pure verification", () => {
  const proofCard = buildCodevalancheAgentStudioProofCard({
    state: {
      ...createEmptyCodevalancheChatKernelState(),
      runId: "run_waiver",
      status: "finished",
      claimWaivers: [{
        claimId: "verification_command",
        reason: "Operator accepted external evidence for this one run.",
        actor: { id: "maintainer", kind: "local_user" },
        createdAt: "2026-07-03T10:00:00.000Z",
      }],
    },
  })

  const waived = proofCard.claims.find((claim) => claim.id === "verification_command")
  assert.equal(proofCard.status, "verified-with-waiver")
  assert.equal(waived?.status, "verified")
  assert.equal(Boolean(waived?.waiver), true)
  assert.match(waived?.note || "", /Waived by local_user:maintainer/)
})

test("buildCodevalancheAgentStudioProjection exposes sanitized CodevalancheRun message parts", () => {
  const events: CodevalancheAgentEvent[] = [
    event("run_1", 1, "run.started", {
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
      permissionSnapshot: [],
    }),
    event("run_1", 2, "tool.stdout", {
      toolCallId: "terminal_1",
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
      chunk: "OPENAI_API_KEY=sk-secret123456",
    }),
  ]
  const projection = buildCodevalancheAgentStudioProjection({ state: engineRunState(events), events })

  assert.deepEqual(projection.messageParts.map((part) => part.kind), ["text", "tool_call"])
  assert.equal(projection.messageParts[1]?.title, "terminal.exec")
  assert.equal(projection.messageParts[1]?.body, "stdout")
  assert.doesNotMatch(JSON.stringify(projection.messageParts), /sk-secret123456/)
})

test("buildCodevalancheAgentStudioProjection keeps the latest truthful state for each native child", () => {
  const events: CodevalancheAgentEvent[] = [
    event("run_child_1", 1, "run.started", {
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
      permissionSnapshot: [],
    }),
    event("run_child_1", 2, "tool.stdout", {
      toolCallId: "external_1",
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      chunk: `${JSON.stringify({
        format: "codevalanche.child_activity.v1",
        source: "claude_cli",
        childId: "toolu_child_1",
        parentChildId: null,
        label: "Inspect queue behavior",
        role: "explorer",
        status: "working",
      })}\n`,
    }),
    event("run_child_1", 3, "tool.stdout", {
      toolCallId: "external_1",
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      chunk: `${JSON.stringify({
        format: "codevalanche.child_activity.v1",
        source: "claude_cli",
        childId: "toolu_child_1",
        parentChildId: null,
        label: "Inspect queue behavior",
        role: "explorer",
        status: "finished",
      })}\n`,
    }),
  ]

  const projection = buildCodevalancheAgentStudioProjection({ state: engineRunState(events), events })

  assert.deepEqual(projection.childActivities, [{
    format: "codevalanche.child_activity.v1",
    source: "claude_cli",
    childId: "toolu_child_1",
    parentChildId: null,
    label: "Inspect queue behavior",
    role: "explorer",
    status: "finished",
  }])
})

test("formatCodevalancheAgentUserFacingError removes stacks and secrets from user messages", () => {
  const message = formatCodevalancheAgentUserFacingError([
    "Error: npm run build failed with OPENAI_API_KEY=sk-secret123456",
    "    at runBuild (C:\\repo\\scripts\\build.js:12:9)",
    "    at async main (C:\\repo\\scripts\\build.js:20:3)",
  ].join("\n"))

  assert.equal(message, "npm run build failed with OPENAI_API_KEY=[REDACTED]")
  assert.doesNotMatch(message, /sk-secret123456/)
  assert.doesNotMatch(message, /\bat\s+/)
  assert.doesNotMatch(message, /build\.js:\d+:\d+/)
})

test("formatCodevalancheAgentUserFacingError maps connection failures to friendly guidance", () => {
  for (const raw of [
    "connect ECONNREFUSED 127.0.0.1:11434",
    "request to http://127.0.0.1:11434/api/chat failed, reason: fetch failed",
    "getaddrinfo ENOTFOUND api.openai.com",
  ]) {
    const message = formatCodevalancheAgentUserFacingError(raw)
    assert.match(message, /Could not reach the service/i)
    assert.doesNotMatch(message, /ECONNREFUSED|ENOTFOUND|fetch failed|11434/i)
  }
})

test("formatCodevalancheAgentUserFacingError explains denied terminal approvals", () => {
  const message = formatCodevalancheAgentUserFacingError("terminal_approval_denied")

  assert.equal(message, "Terminal command was denied. No command was run.")
})

test("formatCodevalancheAgentUserFacingError explains diff verification waiting on explicit terminal approval", () => {
  assert.match(
    formatCodevalancheAgentUserFacingError("external_diff_verification_requires_explicit_terminal_approval"),
    /explicit terminal execution approval.*did not run/i,
  )
})

test("buildCodevalancheAgentStudioTimeline formats failed tool errors without raw stacks", () => {
  const timeline = buildCodevalancheAgentStudioTimeline([
    event("run_1", 1, "tool.failed", {
      toolCallId: "terminal_1",
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
      error: {
        code: "terminal_failed",
        message: [
          "Error: command failed with GH_TOKEN=ghp_secret123456",
          "    at Object.<anonymous> (C:\\repo\\app.js:1:1)",
        ].join("\n"),
      },
    }),
  ])

  assert.equal(timeline[0]?.label, "Action failed")
  // D22/D31: the sentence first, the code in brackets after it. The raw
  // identifier used to lead the line.
  assert.match(timeline[0]?.detail || "", /command failed with GH_TOKEN=\[REDACTED\] \(terminal_failed\)/)
  assert.doesNotMatch(timeline[0]?.detail || "", /ghp_secret123456/)
  assert.doesNotMatch(timeline[0]?.detail || "", /\bat\s+/)
})

test("buildCodevalancheAgentStudioTimeline renders authority denials with reason and error tone", () => {
  const timeline = buildCodevalancheAgentStudioTimeline([
    event("run_1", 1, "authority.denied", {
      toolCallId: "tool_write",
      capabilityId: "fs.write_file",
      providerId: "local-fs",
      reason: "No replayable authority grant matched this mutating tool action.",
    }),
  ])

  assert.equal(timeline[0]?.label, "Blocked: missing authority")
  assert.equal(timeline[0]?.tone, "error")
  assert.match(timeline[0]?.detail || "", /No replayable authority grant/)
  assert.match(timeline[0]?.detail || "", /fs\.write_file/)
})

test("buildCodevalancheAgentStudioTimeline surfaces recovery report scope in evidence detail", () => {
  const timeline = buildCodevalancheAgentStudioTimeline([
    event("run_1", 1, "tool.requested", {
      toolCallId: "tool_revert",
      capabilityId: "fs.write_file",
      providerId: "local-fs",
      input: {},
      cancelPolicy: "reversible",
    }),
    event("run_1", 2, "evidence.added", {
      toolCallId: "tool_revert",
      capabilityId: "fs.write_file",
      providerId: "local-fs",
      kind: "summary",
      content: "reverted",
      recoveryReport: buildCodevalancheRecoveryReport({
        operation: "external-diff-revert",
        completedIntendedScope: true,
        surfaces: {
          filesystem: { state: "verified", evidenceRef: "sha256:app.ts" },
        },
      }),
    }),
  ])

  assert.equal(timeline[1]?.label, "Evidence captured")
  assert.match(timeline[1]?.detail || "", /recovery full/)
  assert.match(timeline[1]?.detail || "", /not checked: .*database/)
})

test("buildCodevalancheAgentStudioTimeline surfaces verification commands as evidence steps", () => {
  const events: CodevalancheAgentEvent[] = [
    event("run_1", 1, "tool.requested", {
      toolCallId: "terminal_1",
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
      input: {
        command: "npm run test:codevalanche-desktop",
        cwd: "C:/repo/.codex-run/external-agent/run_1",
        externalDiffVerification: {
          artifactId: "diff_1",
          worktreePath: "C:/repo/.codex-run/external-agent/run_1",
        },
      },
      cancelPolicy: "non_cancelable_after_start",
    }),
    event("run_1", 2, "tool.started", {
      toolCallId: "terminal_1",
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
    }),
    event("run_1", 3, "tool.exited", {
      toolCallId: "terminal_1",
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
      exitCode: 0,
    }),
    event("run_1", 4, "tool.resolved", {
      toolCallId: "terminal_1",
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
      output: {
        command: "npm run test:codevalanche-desktop",
        exitCode: 0,
      },
    }),
  ]

  const timeline = buildCodevalancheAgentStudioTimeline(events)

  assert.deepEqual(timeline.map((item) => [item.label, item.detail, item.tone]), [
    ["Verification queued", "npm run test:codevalanche-desktop", "waiting"],
    ["Verification started", "npm run test:codevalanche-desktop", "running"],
    ["Verification exited", "exit 0", "success"],
    ["Verification passed", "npm run test:codevalanche-desktop", "success"],
  ])
})

test("buildCodevalancheAgentStudioTimeline marks failed verification exits clearly", () => {
  const events: CodevalancheAgentEvent[] = [
    event("run_1", 1, "tool.requested", {
      toolCallId: "terminal_1",
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
      input: {
        command: "npm run build",
      },
      cancelPolicy: "non_cancelable_after_start",
    }),
    event("run_1", 2, "tool.exited", {
      toolCallId: "terminal_1",
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
      exitCode: 1,
    }),
    event("run_1", 3, "tool.failed", {
      toolCallId: "terminal_1",
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
      error: {
        code: "build_failed",
        message: "npm build failed",
      },
    }),
  ]

  const timeline = buildCodevalancheAgentStudioTimeline(events)

  assert.deepEqual(timeline.map((item) => [item.label, item.tone]), [
    ["Verification queued", "waiting"],
    ["Verification exited", "error"],
    ["Verification failed", "error"],
  ])
  assert.equal(timeline[2]?.detail, "npm build failed (build_failed)")
})

test("buildCodevalancheAgentStudioTimeline and history surface engine cost posture", () => {
  const events: CodevalancheAgentEvent[] = [
    event("run_1", 1, "run.started", {
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
      engine: {
        selectedModelId: "openai:gpt-5.5",
        source: "manual",
        providerId: "openai",
        engineKind: "remote",
        costPosture: "provider_billing",
        privacyPosture: "remote_api",
      },
      permissionSnapshot: [],
    }),
    event("run_1", 2, "run.finished", {}),
  ]

  const timeline = buildCodevalancheAgentStudioTimeline(events)
  const history = historyFromJournal(events)
  const proofCard = buildCodevalancheAgentStudioProofCard({
    state: engineRunState(events),
  })

  assert.equal(
    timeline.find((item) => item.label === "Engine selected")?.detail,
    "openai:gpt-5.5 (manual | remote | provider billing | remote API)",
  )
  assert.equal(history[0]?.engineLabel, "openai:gpt-5.5 (manual | remote | provider billing | remote API)")
  assert.ok(proofCard.claims.some((claim) =>
    claim.id === "engine_selected" &&
    claim.claim.includes("cost posture") &&
    claim.note === "manual | remote | provider billing | remote API"
  ))
})

test("buildCodevalancheAgentStudioRunHistory derives completed run duration from durable event timestamps", () => {
  const events: CodevalancheAgentEvent[] = [
    {
      ...event("run_duration", 1, "run.started", {
        actor: { id: "local-user", kind: "local_user" },
        workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
        permissionSnapshot: [],
      }),
      ts: "2026-06-03T18:00:01.250Z",
    },
    {
      ...event("run_duration", 2, "run.finished", {}),
      ts: "2026-06-03T18:00:48.875Z",
    },
  ]

  const history = historyFromJournal(events)

  assert.equal(history[0]?.durationMs, 47_625)
})

test("a recovered old run leaves worked duration unknown rather than counting the later handoff", () => {
  const runId = "run_recovered_duration"
  const tool = { toolCallId: "tool_recovered", capabilityId: "external_agent.run", providerId: "external-agent" }
  const at = (seq: number, kind: CodevalancheAgentEvent["kind"], payload: unknown, ts: string) =>
    ({ ...event(runId, seq, kind, payload), ts })
  const events: CodevalancheAgentEvent[] = [
    at(1, "run.started", { actor: { id: "local-user", kind: "local_user" },
      workspace: { id: "workspace_1", rootRef: "local:C:/repo" }, permissionSnapshot: [] }, "2026-09-29T21:26:27.795Z"),
    at(2, "tool.requested", { ...tool, cancelPolicy: "boundary_only", input: { prompt: "QA recovery" } }, "2026-09-29T21:26:27.917Z"),
    at(3, "tool.started", tool, "2026-09-29T21:26:28.000Z"),
    at(4, "tool.stdout", { ...tool, chunk: "provider initialized" }, "2026-09-29T21:26:28.989Z"),
    at(5, "tool.failed", { ...tool, error: { code: "external_agent_interrupted_by_runtime_restart", message: "runtime restarted" } }, "2026-09-29T21:27:05.221Z"),
    at(6, "run.recovery.decision", { decision: "continue", uncertainToolCallId: tool.toolCallId,
      verification: "required", handoffRunId: "run_replacement" }, "2026-09-29T21:34:57.276Z"),
    at(7, "run.cancel.requested", { reason: "recovery_continued_in_new_run" }, "2026-09-29T21:34:57.290Z"),
    at(8, "run.cancelled", { reason: "safe_boundary_reached" }, "2026-09-29T21:34:57.307Z"),
  ]
  const row = historyFromJournal(events)[0]
  assert.equal(row?.status, "cancelled")
  assert.equal(row?.durationMs, null, "neither the last output nor the delayed closure proves the worker's end time")
  assert.equal(row?.lastTs, "2026-09-29T21:34:57.307Z", "the durable closure time remains visible for ordering")
})

test("a quiet ten-minute run keeps terminal duration, but a restarted quiet run has no exact worked duration", () => {
  const startedAt = "2026-09-29T12:00:00.000Z"
  const eventAt = (runId: string, seq: number, kind: CodevalancheAgentEvent["kind"], payload: unknown, ts: string) =>
    ({ ...event(runId, seq, kind, payload), ts })
  const start = (runId: string) => eventAt(runId, 1, "run.started", {
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" }, permissionSnapshot: [],
  }, startedAt)
  const tool = { toolCallId: "tool_quiet", capabilityId: "external_agent.run", providerId: "external-agent" }
  const ordinary = [
    start("run_quiet_finished"),
    eventAt("run_quiet_finished", 2, "tool.requested", { ...tool, cancelPolicy: "boundary_only", input: { prompt: "think" } }, "2026-09-29T12:00:01.000Z"),
    eventAt("run_quiet_finished", 3, "tool.started", tool, "2026-09-29T12:00:01.100Z"),
    eventAt("run_quiet_finished", 4, "tool.resolved", { ...tool, result: { ok: true } }, "2026-09-29T12:10:00.000Z"),
    eventAt("run_quiet_finished", 5, "run.finished", { reason: "completed" }, "2026-09-29T12:10:00.000Z"),
  ]
  assert.equal(historyFromJournal(ordinary)[0]?.durationMs, 600_000)
  const restarted = [
    start("run_quiet_restarted"),
    eventAt("run_quiet_restarted", 2, "tool.requested", { ...tool, cancelPolicy: "boundary_only", input: { prompt: "think" } }, "2026-09-29T12:00:01.000Z"),
    eventAt("run_quiet_restarted", 3, "tool.started", tool, "2026-09-29T12:00:01.100Z"),
    eventAt("run_quiet_restarted", 4, "tool.failed", { ...tool, error: { code: "external_agent_interrupted_by_runtime_restart", message: "restarted" } }, "2026-09-29T12:10:30.000Z"),
    eventAt("run_quiet_restarted", 5, "run.recovery.decision", { decision: "continue", uncertainToolCallId: tool.toolCallId,
      verification: "required", handoffRunId: "run_quiet_replacement" }, "2026-09-29T12:18:30.000Z"),
    eventAt("run_quiet_restarted", 6, "run.cancel.requested", { reason: "recovery_continued_in_new_run" }, "2026-09-29T12:18:30.100Z"),
    eventAt("run_quiet_restarted", 7, "run.cancelled", { reason: "safe_boundary_reached" }, "2026-09-29T12:18:30.200Z"),
  ]
  const row = historyFromJournal(restarted)[0]
  assert.equal(row?.durationMs, null, "the quiet period and decision wait cannot be split into an exact work duration")
  assert.equal(row?.lastTs, "2026-09-29T12:18:30.200Z")
})

test("buildCodevalancheAgentStudioRunHistory summarizes multiple runs newest first", () => {
  const events: CodevalancheAgentEvent[] = [
    event("run_1", 1, "run.started", {
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: "workspace_1", rootRef: "local:C:/repo", conversationId: "conversation_1" },
      permissionSnapshot: [],
    }),
    event("run_1", 2, "run.finished", {}),
    {
      ...event("run_2", 1, "run.started", {
        actor: { id: "local-user", kind: "local_user" },
        workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
        permissionSnapshot: [],
      }),
      ts: "2026-06-03T18:01:00.000Z",
    },
    {
      ...event("run_2", 2, "run.cancel.requested", { reason: "user" }),
      ts: "2026-06-03T18:01:01.000Z",
    },
  ]

  const history = historyFromJournal(events)

  assert.deepEqual(history.map((item) => item.runId), ["run_2", "run_1"])
  assert.equal(history[0]?.status, "cancel_requested")
  assert.equal(history[0]?.workspaceId, "workspace_1")
  assert.equal(history[0]?.workspaceRoot, "C:/repo")
  assert.equal(history[0]?.workspaceRootRef, "local:C:/repo")
  assert.equal(history[1]?.conversationId, "conversation_1")
  assert.equal(history[0]?.eventCount, 2)
  assert.equal(history[1]?.status, "finished")
})

test("buildCodevalancheAgentStudioRunHistory filters by local workspace root", () => {
  const events: CodevalancheAgentEvent[] = [
    event("run_1", 1, "run.started", {
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: "workspace_1", rootRef: "local:C:/repo-one" },
      permissionSnapshot: [],
    }),
    event("run_1", 2, "run.finished", {}),
    event("run_2", 1, "run.started", {
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: "workspace_2", rootRef: "local:C:\\repo-two\\" },
      permissionSnapshot: [],
    }),
    event("run_2", 2, "run.finished", {}),
  ]

  const history = historyFromJournal(events, { workspaceRoot: "C:/repo-two" })

  assert.deepEqual(history.map((item) => item.runId), ["run_2"])
  assert.equal(history[0]?.workspaceRoot, "C:\\repo-two\\")
})

test("buildCodevalancheAgentStudioRunHistory filters by an existing tool capability without changing items", () => {
  const events: CodevalancheAgentEvent[] = [
    event("run_terminal", 1, "run.started", {
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
      permissionSnapshot: [],
    }),
    event("run_terminal", 2, "tool.requested", {
      toolCallId: "terminal_1",
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
      input: { command: "git status" },
      cancelPolicy: "boundary_only",
    }),
    event("run_other", 1, "run.started", {
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
      permissionSnapshot: [],
    }),
    event("run_other", 2, "tool.requested", {
      toolCallId: "read_1",
      capabilityId: "fs.read_file",
      providerId: "local-fs",
      input: { relativePath: "README.md" },
      cancelPolicy: "immediate",
    }),
  ]

  const history = historyFromJournal(events, { capabilityId: "terminal.exec" })

  assert.deepEqual(history.map((item) => item.runId), ["run_terminal"])
  assert.equal("capabilityIds" in (history[0] || {}), false)
})

test("buildCodevalancheAgentStudioRunHistory includes proof and engine metadata for run artifacts", () => {
  const events: CodevalancheAgentEvent[] = [
    event("run_1", 1, "run.started", {
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
      engine: { selectedModelId: "creator-local:llama3", source: "manual" },
      permissionSnapshot: [],
    }),
    event("run_1", 2, "tool.resolved", {
      toolCallId: "external_1",
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      output: {
        worktreePath: "C:/repo/.codex-run/external-agent/run_1",
        exitCode: 0,
        evidenceCount: 1,
        diffArtifact: {
          artifactId: "diff_1",
          format: "unified_diff",
          content: "diff --git a/app/page.tsx b/app/page.tsx\n--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-old\n+new\n",
        },
      },
    }),
    event("run_1", 3, "tool.requested", {
      toolCallId: "terminal_1",
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
      input: {
        command: "npm run test:codevalanche-desktop",
        cwd: "C:/repo/.codex-run/external-agent/run_1",
      },
      cancelPolicy: "non_cancelable_after_start",
    }),
    event("run_1", 4, "tool.exited", {
      toolCallId: "terminal_1",
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
      exitCode: 0,
    }),
    event("run_1", 5, "tool.resolved", {
      toolCallId: "terminal_1",
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
      stdout: ["pass"],
      stderr: [],
    }),
    event("run_1", 6, "external_diff.decided", {
      approvalId: "external_diff_external_1",
      toolCallId: "external_1",
      artifactId: "diff_1",
      decision: "approve",
      result: "applied",
      applied: true,
      disposedSandbox: true,
      worktreePath: "C:/repo/.codex-run/external-agent/run_1",
      changedPaths: ["app/page.tsx"],
      diffSha256: "a".repeat(64),
    }),
  ]

  const history = historyFromJournal(events)

  assert.equal(history[0]?.engineLabel, "creator-local:llama3 (manual)")
  assert.equal(history[0]?.proofCardStatus, "verified")
  assert.equal(history[0]?.proofVerified, true)
  assert.deepEqual(history[0]?.proofClaimCounts, { verified: 6, unverified: 0, unknown: 0, failed: 0, waived: 0 })
  assert.equal(history[0]?.changedPathCount, 1)
  assert.equal(history[0]?.diffDecisionResult, "applied")
})

test("buildCodevalancheAgentStudioProjection avoids confident finished summary without proof", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "finished",
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.status, "finished")
  assert.equal(projection.proofCard.status, "partial")
  assert.equal(projection.summary, "Run finished; proof is incomplete.")
})

test("buildCodevalancheAgentStudioProjection reports verified proof in finished summary", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "finished",
    toolCalls: [
      {
        toolCallId: "terminal_1",
        capabilityId: "terminal.exec",
        providerId: "local-terminal",
        status: "resolved",
        cancelPolicy: "non_cancelable_after_start",
        input: {
          command: "npm run test:codevalanche-desktop",
          cwd: "C:/repo",
        },
        stdout: ["pass"],
        stderr: [],
        exitCode: 0,
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.status, "finished")
  assert.equal(projection.proofCard.status, "verified")
  assert.equal(projection.summary, "Run finished with verified proof.")
})

test("buildCodevalancheAgentStudioProjection keeps external diff decision prominent after run.finished", () => {
  const events: CodevalancheAgentEvent[] = [
    event("run_1", 1, "run.started", {
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
      permissionSnapshot: [],
    }),
    event("run_1", 2, "tool.requested", {
      toolCallId: "external_1",
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      input: {
        goal: "Modify file",
        workspaceRoot: "C:/repo",
        sandboxRoot: "C:/repo/.codex-run/external-agent/run_1",
      },
      cancelPolicy: "boundary_only",
    }),
    event("run_1", 3, "tool.resolved", {
      toolCallId: "external_1",
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      output: {
        worktreePath: "C:/repo/.codex-run/external-agent/run_1",
        exitCode: 0,
        diffArtifact: {
          artifactId: "diff_1",
          format: "unified_diff",
          content: "diff --git a/app/page.tsx b/app/page.tsx\n--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-old\n+new\n",
        },
      },
    }),
    event("run_1", 4, "external_diff.decision_requested", {
      approvalId: "external_diff_external_1",
      toolCallId: "external_1",
      artifactId: "diff_1",
      decision: "approve",
      worktreePath: "C:/repo/.codex-run/external-agent/run_1",
      changedPaths: ["app/page.tsx"],
      diffSha256: "a".repeat(64),
      requestId: "req_diff",
    }),
    event("run_1", 5, "external_diff.decided", {
      approvalId: "external_diff_external_1",
      toolCallId: "external_1",
      artifactId: "diff_1",
      decision: "approve",
      result: "applied",
      applied: true,
      disposedSandbox: true,
      worktreePath: "C:/repo/.codex-run/external-agent/run_1",
      changedPaths: ["app/page.tsx"],
      diffSha256: "a".repeat(64),
      requestId: "req_diff",
    }),
    event("run_1", 6, "run.finished", { reason: "external_diff_applied" }),
  ]

  const projection = buildCodevalancheAgentStudioProjection({ state: engineRunState(events), events })

  assert.equal(projection.status, "external_diff_decided")
  assert.equal(projection.summary, "Proposed changes were applied to the workspace.")
  assert.equal(projection.changeSet?.applyStatus, "applied")
  assert.equal(projection.changeSet?.approvalKind, "explicit")
  assert.deepEqual(projection.changeSet?.evidenceRefs, [
    "approval:external_diff_external_1",
    `sha256:${"a".repeat(64)}`,
    "artifact:diff_1",
  ])
  assert.equal(projection.timeline.at(-1)?.label, "Run finished")
})

test("buildCodevalancheAgentStudioProjection keeps unresolved external diff prominent after run.finished", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "finished",
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "resolved",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
        output: {
          worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          exitCode: 0,
          diffArtifact: {
            artifactId: "diff_external_1",
            format: "unified_diff",
            content: "diff --git a/app/page.tsx b/app/page.tsx\n--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-old\n+new\n",
          },
        },
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  // P09 P7: the engine finished the run; the undecided diff stays prominent in the summary and the card.
  assert.equal(projection.status, "finished")
  assert.match(projection.summary, /Verify first\./)
  assert.equal(projection.externalDiff?.approvalId, "external_diff_external_1")
  assert.doesNotMatch(
    JSON.stringify({ summary: projection.summary, proofCard: projection.proofCard, timeline: projection.timeline }),
    /External agent|External diff|Tool output|Diff decision requested/,
  )
})

test("buildCodevalancheAgentStudioProjection maps resolved external diff to UI-safe preview", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "running",
    engine: { selectedModelId: "creator-local:llama3", source: "manual" },
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "resolved",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
        output: {
          worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          exitCode: 0,
          evidenceCount: 2,
          diffArtifact: {
            artifactId: "diff_external_1",
            format: "unified_diff",
            content: "diff --git a/app/page.tsx b/app/page.tsx\n--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-OLD_SECRET=sk-abc123456\n+next\n",
          },
        },
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.status, "running", "P09 P7: the engine still runs the run")
  assert.equal(projection.externalDiff?.approvalId, "external_diff_external_1")
  assert.equal(projection.externalDiff?.artifactId, "diff_external_1")
  assert.deepEqual(projection.externalDiff?.changedPaths, ["app/page.tsx"])
  assert.equal(projection.externalDiff?.evidenceCount, 2)
  assert.equal(projection.externalDiff?.addedLineCount, 1)
  assert.equal(projection.externalDiff?.deletedLineCount, 1)
  assert.equal(projection.externalDiff?.previewTruncated, false)
  assert.equal(projection.externalDiffVerified, false)
  assert.equal(projection.proofCard.status, "partial")
  assert.ok(projection.proofCard.claims.some((claim) => claim.id === "engine_selected" && claim.status === "verified"))
  assert.ok(projection.proofCard.claims.some((claim) => claim.id === "external_diff_artifact" && claim.status === "verified"))
  assert.ok(projection.proofCard.claims.some((claim) => claim.id === "verification_command" && claim.status === "unverified"))
  assert.doesNotMatch(JSON.stringify(projection), /sk-abc123456/)
  assert.match(projection.externalDiff?.unifiedDiff || "", /\[REDACTED\]/)
  assert.match(projection.externalDiff?.unifiedDiffPreview || "", /\[REDACTED\]/)
})

test("buildCodevalancheAgentStudioProjection does not verify a partial external diff proof", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "running",
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "resolved",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
        output: {
          worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          exitCode: 0,
          evidenceCount: 0,
          diffArtifact: {
            artifactId: "diff_external_1",
            format: "unified_diff",
            content: "diff --git a/app/page.tsx b/app/page.tsx\n--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-old\n+new\n",
          },
        },
      },
      {
        toolCallId: "terminal_1",
        capabilityId: "terminal.exec",
        providerId: "local-terminal",
        status: "resolved",
        cancelPolicy: "non_cancelable_after_start",
        input: {
          command: "npm run typecheck",
          cwd: "C:/repo/.codex-run/external-agent/run_1",
        },
        stdout: ["pass"],
        stderr: [],
        exitCode: 0,
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.proofCard.status, "partial")
  assert.equal(projection.externalDiffVerified, false)
  assert.ok(projection.proofCard.claims.some((claim) => claim.id === "verification_command" && claim.status === "verified"))
  assert.ok(projection.proofCard.claims.some((claim) => claim.id === "external_agent_evidence" && claim.status === "unverified"))
})

test("buildCodevalancheAgentStudioProjection exposes Codex SDK run metadata", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "finished",
    engine: {
      selectedModelId: "codex:gpt-5.4",
      source: "manual",
      reasoningEffort: "high",
    },
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "resolved",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
        output: {
          worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          exitCode: 0,
          diffArtifact: {
            artifactId: "diff_external_1",
            format: "unified_diff",
            content: "--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-Before\n+After\n",
          },
          evidenceCount: 3,
          codex: {
            format: "codevalanche.codex_cli.run_telemetry.v1",
            runtime: "app-server",
            threadId: "thread_existing",
            usage: {
              input_tokens: 10,
              cached_input_tokens: 2,
              output_tokens: 4,
              reasoning_output_tokens: 1,
            },
            usageProjection: {
              format: "codevalanche.codex_cli.usage_projection.v1",
              providerSnapshotScope: "thread_cumulative",
              runScope: "turn",
              status: "exact",
              basis: "prior_checkpoint_delta",
              usage: {
                input_tokens: 3,
                cached_input_tokens: 1,
                output_tokens: 2,
                reasoning_output_tokens: 1,
              },
            },
            contextWindow: {
              format: "codevalanche.codex_app_server.context_window.v1",
              status: "exact",
              source: "thread_token_usage_last",
              selectedModelId: "codex:gpt-5.4",
              connectionId: "0123456789abcdef0123456789abcdef",
              threadId: "thread_existing",
              turnId: "turn_existing",
              activeContextTokens: 18_000,
              modelContextWindowTokens: 128_000,
            },
            eventCounts: {
              "thread.started": 1,
              "turn.completed": 1,
            },
            itemCounts: {
              "command_execution": 1,
            },
          },
        },
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.codex?.threadId, "thread_existing")
  assert.equal(projection.codex?.usage?.input_tokens, 10)
  assert.deepEqual(projection.codex?.usageProjection, {
    format: "codevalanche.codex_cli.usage_projection.v1",
    providerSnapshotScope: "thread_cumulative",
    runScope: "turn",
    status: "exact",
    basis: "prior_checkpoint_delta",
    usage: {
      input_tokens: 3,
      cached_input_tokens: 1,
      output_tokens: 2,
      reasoning_output_tokens: 1,
    },
  })
  assert.deepEqual(projection.codex?.contextWindow, {
    format: "codevalanche.codex_app_server.context_window.v1",
    status: "exact",
    source: "thread_token_usage_last",
    selectedModelId: "codex:gpt-5.4",
    connectionId: "0123456789abcdef0123456789abcdef",
    threadId: "thread_existing",
    turnId: "turn_existing",
    activeContextTokens: 18_000,
    modelContextWindowTokens: 128_000,
  })
  assert.deepEqual(projection.contextOccupancy, {
    kind: "retained_context",
    precision: "exact",
    source: "provider_reported",
    selectedModelId: "codex:gpt-5.4",
    connectionId: "0123456789abcdef0123456789abcdef",
    activeContextTokens: 18_000,
    effectiveWindowTokens: 128_000,
  })
  assert.equal(projection.codex?.eventCounts["turn.completed"], 1)
  assert.equal(projection.codex?.itemCounts.command_execution, 1)

  const mismatchedState = structuredClone(state)
  const mismatchedCodex = (mismatchedState.toolCalls[0]?.output as {
    codex?: { contextWindow?: { threadId?: string } }
  } | null)?.codex
  if (!mismatchedCodex?.contextWindow) assert.fail("missing context fixture")
  mismatchedCodex.contextWindow.threadId = "thread_other"
  const mismatchedProjection = buildCodevalancheAgentStudioProjection({ state: mismatchedState })
  assert.equal(mismatchedProjection.codex?.contextWindow, null)
  assert.equal(mismatchedProjection.contextOccupancy, null)

  const sdkState = structuredClone(state)
  const sdkCodex = (sdkState.toolCalls[0]?.output as {
    codex?: { runtime?: string }
  } | null)?.codex
  if (!sdkCodex) assert.fail("missing Codex fixture")
  sdkCodex.runtime = "sdk"
  const sdkProjection = buildCodevalancheAgentStudioProjection({ state: sdkState })
  assert.equal(sdkProjection.codex?.contextWindow, null)
  assert.equal(sdkProjection.contextOccupancy, null)

  const mismatchedModelState = structuredClone(state)
  if (!mismatchedModelState.engine) assert.fail("missing engine fixture")
  mismatchedModelState.engine.selectedModelId = "codex:gpt-5.6-sol"
  const mismatchedModelProjection = buildCodevalancheAgentStudioProjection({ state: mismatchedModelState })
  assert.equal(mismatchedModelProjection.codex?.contextWindow, null)
  assert.equal(mismatchedModelProjection.contextOccupancy, null)

  const forgedInternalEditState = structuredClone(state)
  forgedInternalEditState.toolCalls[0]!.capabilityId = "fs.edit_file"
  assert.equal(buildCodevalancheAgentStudioProjection({ state: forgedInternalEditState }).codex, null)

  const nonCodexState = structuredClone(state)
  if (!nonCodexState.engine) assert.fail("missing engine fixture")
  nonCodexState.engine.selectedModelId = "claude:claude-sonnet-5"
  assert.equal(buildCodevalancheAgentStudioProjection({ state: nonCodexState }).codex, null)
})

test("proof card separates selected and executed external-agent model identity", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_claude",
    status: "finished",
    engine: {
      selectedModelId: "claude:claude-sonnet-5",
      source: "manual",
      reasoningEffort: "extra_high",
    },
    toolCalls: [{
      toolCallId: "external_claude",
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      status: "resolved",
      cancelPolicy: "boundary_only",
      stdout: [],
      stderr: [],
      output: {
        worktreePath: "C:/repo/.codex-run/external-agent/run_claude",
        exitCode: 0,
        diffArtifact: { artifactId: "diff_claude", format: "unified_diff", content: "" },
        evidenceCount: 1,
        capabilityManifest: {
          format: "codevalanche.external_agent.capability_manifest.v1",
          providerId: "external-agent",
          modelId: "claude-sonnet-5",
          selectedModelId: "claude:claude-sonnet-5",
          executedModelId: "claude-sonnet-5",
          reasoningEffort: "extra_high",
          reasoningEffortEvidence: "cli_argument",
        },
      },
    }],
  }

  const proofCard = buildCodevalancheAgentStudioProofCard({ state })
  const identity = proofCard.claims.find((claim) => claim.id === "external_agent_model_identity")
  assert.equal(identity?.status, "verified")
  assert.deepEqual(identity?.evidenceRefs, [
    "selected:claude:claude-sonnet-5",
    "executed:claude-sonnet-5",
  ])
  assert.equal(identity?.note, "effort:extra_high | effort evidence:cli_argument")
})

/**
 * A manifest that carries only the generic `modelId` has not observed anything: for the Codex
 * routes `modelId` IS the request's own selection. Promoting it into the executed slot made the
 * claim report "verified" for an identity its own note said the provider never reported.
 */
function identityClaimForManifest(manifest: Record<string, unknown>) {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_identity",
    status: "finished",
    engine: { selectedModelId: "codex:gpt-5.6-sol", source: "manual" },
    toolCalls: [{
      toolCallId: "external_identity",
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      status: "resolved",
      cancelPolicy: "boundary_only",
      stdout: [],
      stderr: [],
      output: {
        worktreePath: "C:/repo",
        exitCode: 0,
        evidenceCount: 1,
        capabilityManifest: {
          format: "codevalanche.external_agent.capability_manifest.v1",
          providerId: "external-agent",
          ...manifest,
        },
      },
    }],
  }
  return buildCodevalancheAgentStudioProofCard({ state })
    .claims.find((claim) => claim.id === "external_agent_model_identity")
}

test("a generic modelId is never promoted to executed-model evidence", () => {
  const identity = identityClaimForManifest({ modelId: "codex:gpt-5.6-sol" })

  assert.equal(identity?.status, "unknown")
  assert.deepEqual(identity?.evidenceRefs, [
    "selected:codex:gpt-5.6-sol",
    "executed:unknown",
  ])
  assert.equal(identity?.note, "Executed model identity was not reported by the provider.")
})

test("a selection alone stays unknown", () => {
  const identity = identityClaimForManifest({
    modelId: null,
    selectedModelId: "codex:gpt-5.6-sol",
  })

  assert.equal(identity?.status, "unknown")
  assert.deepEqual(identity?.evidenceRefs, ["selected:codex:gpt-5.6-sol", "executed:unknown"])
})

test("an explicitly reported executed model is verified", () => {
  const identity = identityClaimForManifest({
    modelId: "gpt-5.6-sol",
    selectedModelId: "codex:gpt-5.6-sol",
    executedModelId: "gpt-5.6-sol",
  })

  assert.equal(identity?.status, "verified")
  assert.deepEqual(identity?.evidenceRefs, ["selected:codex:gpt-5.6-sol", "executed:gpt-5.6-sol"])
})

test("an executed model that differs from the selection is recorded as observed", () => {
  const identity = identityClaimForManifest({
    modelId: "codex:gpt-5.6-sol",
    selectedModelId: "codex:gpt-5.6-sol",
    executedModelId: "gpt-5.5",
  })

  assert.equal(identity?.status, "verified")
  assert.deepEqual(identity?.evidenceRefs, ["selected:codex:gpt-5.6-sol", "executed:gpt-5.5"])
})

test("a manifest with neither selection nor executed identity yields no claim", () => {
  assert.equal(identityClaimForManifest({ modelId: null }), undefined)
  assert.equal(identityClaimForManifest({ modelId: "   " }), undefined)
})

test("buildCodevalancheAgentStudioProjection bounds long external diff preview", () => {
  const longDiff = [
    "diff --git a/app/page.tsx b/app/page.tsx",
    "--- a/app/page.tsx",
    "+++ b/app/page.tsx",
    "@@",
    ...Array.from({ length: 70 }, (_, index) => (index % 2 === 0 ? `-old ${index}` : `+new ${index}`)),
  ].join("\n")
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "running",
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "resolved",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
        output: {
          worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          exitCode: 0,
          diffArtifact: {
            artifactId: "diff_external_1",
            format: "unified_diff",
            content: longDiff,
          },
        },
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.externalDiff?.previewTruncated, true)
  assert.equal(projection.externalDiff?.unifiedDiffPreview.split(/\r?\n/).length, 48)
  assert.equal(projection.externalDiff?.addedLineCount, 35)
  assert.equal(projection.externalDiff?.deletedLineCount, 35)
})

test("buildCodevalancheAgentStudioProjection maps recorded external diff decision", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "running",
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "resolved",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
        output: {
          worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          exitCode: 0,
          evidenceCount: 1,
          diffArtifact: {
            artifactId: "diff_external_1",
            format: "unified_diff",
            content: "diff --git a/app/page.tsx b/app/page.tsx\n--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-old\n+new\n",
          },
        },
      },
    ],
    externalDiffDecisions: [
      {
        approvalId: "external_diff_external_1",
        toolCallId: "external_1",
        artifactId: "diff_external_1",
        decision: "approve",
        result: "applied",
        status: "decided",
        applied: true,
        disposedSandbox: true,
        worktreePath: "C:/repo/.codex-run/external-agent/run_1",
        changedPaths: ["app/page.tsx"],
        diffSha256: "a".repeat(64),
        requestedAt: "2026-06-03T18:00:02.000Z",
        decidedAt: "2026-06-03T18:00:03.000Z",
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.status, "running", "P09 P7: the engine still runs the run")
  assert.equal(projection.externalDiffDecision?.result, "applied")
  assert.equal(projection.externalDiffDecision?.applied, true)
  assert.deepEqual(projection.externalDiffDecision?.changedPaths, ["app/page.tsx"])
  assert.ok(projection.proofCard.claims.some((claim) => claim.id === "external_diff_decision" && claim.status === "verified"))
})

test("buildCodevalancheAgentStudioProjection summarizes rejected diff as discarded sandbox", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "running",
    externalDiffDecisions: [
      {
        approvalId: "external_diff_external_1",
        toolCallId: "external_1",
        artifactId: "diff_external_1",
        decision: "reject",
        status: "decided",
        result: "rejected",
        applied: false,
        disposedSandbox: true,
        worktreePath: "C:/repo/.codex-run/external-agent/run_1",
        changedPaths: ["app/page.tsx"],
        diffSha256: "abc123",
        requestedAt: "2026-06-03T10:00:00.000Z",
        decidedAt: "2026-06-03T10:00:01.000Z",
      },
    ],
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "resolved",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
        output: {
          worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          exitCode: 0,
          evidenceCount: 1,
          diffArtifact: {
            artifactId: "diff_external_1",
            format: "unified_diff",
            content: "diff --git a/app/page.tsx b/app/page.tsx\n--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-old\n+new\n",
          },
        },
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })
  const decisionClaim = projection.proofCard.claims.find((claim) => claim.id === "external_diff_decision")

  assert.equal(projection.status, "running", "P09 P7: the engine still runs the run")
  assert.equal(projection.summary, "Proposed changes were rejected and the sandbox was discarded.")
  assert.equal(projection.externalDiffDecision?.applied, false)
  assert.equal(projection.externalDiffDecision?.disposedSandbox, true)
  assert.equal(decisionClaim?.status, "verified")
  assert.equal(decisionClaim?.note, "reject:rejected; workspace unchanged; sandbox discarded")
})

test("buildCodevalancheAgentStudioProofCard verifies diff evidence and terminal verification", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "finished",
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "resolved",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
        output: {
          worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          exitCode: 0,
          evidenceCount: 1,
          diffArtifact: {
            artifactId: "diff_external_1",
            format: "unified_diff",
            content: "diff --git a/app/page.tsx b/app/page.tsx\n--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-old\n+new\n",
          },
        },
      },
      {
        toolCallId: "terminal_1",
        capabilityId: "terminal.exec",
        providerId: "local-terminal",
        status: "resolved",
        cancelPolicy: "non_cancelable_after_start",
        input: {
          command: "npm run test:codevalanche-desktop",
          cwd: "C:/repo/.codex-run/external-agent/run_1",
        },
        stdout: ["pass"],
        stderr: [],
        exitCode: 0,
      },
    ],
  }

  const proofCard = buildCodevalancheAgentStudioProofCard({ state })

  assert.equal(proofCard.status, "verified")
  assert.deepEqual(
    proofCard.claims.map((claim) => [claim.id, claim.status]),
    [
      ["external_diff_artifact", "verified"],
      ["external_diff_paths", "verified"],
      ["external_agent_evidence", "verified"],
      ["verification_command", "verified"],
    ],
  )
})

test("buildCodevalancheAgentStudioProjection verifies an external diff from exact verification metadata", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "finished",
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "resolved",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
        output: {
          worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          exitCode: 0,
          evidenceCount: 1,
          diffArtifact: {
            artifactId: "diff_external_1",
            format: "unified_diff",
            content: "diff --git a/app/page.tsx b/app/page.tsx\n--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-old\n+new\n",
          },
        },
      },
      {
        toolCallId: "terminal_1",
        capabilityId: "terminal.exec",
        providerId: "local-terminal",
        status: "resolved",
        cancelPolicy: "non_cancelable_after_start",
        input: {
          command: "git diff --check",
          cwd: "C:/repo/.codex-run/external-agent/run_1",
          externalDiffVerification: {
            approvalId: "external_diff_external_1",
            artifactId: "diff_external_1",
            diffSha256: "abc123",
            worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          },
        },
        stdout: ["pass"],
        stderr: [],
        output: { exitCode: 0 },
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.externalDiffVerified, true)
  assert.equal(projection.proofCard.claims.find((claim) => claim.id === "verification_command")?.status, "verified")
})

test("buildCodevalancheAgentStudioProjection accepts bound native Codex verification without a duplicate terminal call", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_native",
    status: "finished",
    toolCalls: [{
      toolCallId: "external_native",
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      status: "resolved",
      cancelPolicy: "boundary_only",
      stdout: [],
      stderr: [],
      input: {
        verificationCommand: "node --test test/add.test.mjs",
      },
      output: {
        worktreePath: "C:/repo/.codex-run/external-agent/run_native",
        evidenceCount: 2,
        diffArtifact: {
          artifactId: "diff_native",
          format: "unified_diff",
          content: "diff --git a/src/add.mjs b/src/add.mjs\n--- a/src/add.mjs\n+++ b/src/add.mjs\n@@\n-old\n+new\n",
        },
      },
    }],
    evidence: [
      {
        toolCallId: "external_native",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        kind: "artifact",
        content: JSON.stringify({
          format: "codevalanche.codex_sdk.event.v1",
          source: "codex_sdk",
          schema: "codevalanche.harness_semantic_event.v1",
          harnessId: "codex",
          eventType: "item/completed",
          stage: "item",
          status: "completed",
          itemId: "file_change_1",
          itemType: "file_change",
          details: {
            status: "completed",
            changes: [{ path: "src/add.mjs", kind: "update" }],
          },
          raw: {
            item: {
              id: "file_change_1",
              type: "fileChange",
              status: "completed",
              changes: [{ path: "src/add.mjs", kind: "update" }],
            },
          },
        }),
      },
      {
        toolCallId: "external_native",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        kind: "artifact",
        content: JSON.stringify({
          format: "codevalanche.codex_sdk.event.v1",
          source: "codex_sdk",
          schema: "codevalanche.harness_semantic_event.v1",
          harnessId: "codex",
          eventType: "item/completed",
          stage: "item",
          status: "completed",
          itemId: "command_execution_1",
          itemType: "command_execution",
          details: {
            command: "\"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -Command 'node --test test/add.test.mjs'",
            status: "completed",
            exitCode: 0,
          },
          raw: {
            item: {
              id: "command_execution_1",
              type: "commandExecution",
              command: "\"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -Command 'node --test test/add.test.mjs'",
              status: "completed",
              exitCode: 0,
            },
          },
        }),
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.externalDiffVerified, true)
  assert.equal(state.toolCalls.some((toolCall) => toolCall.capabilityId === "terminal.exec"), false)
  assert.deepEqual(
    projection.proofCard.claims.find((claim) => claim.id === "verification_command"),
    {
      id: "verification_command",
      claim: "Native verification command completed after the file change.",
      status: "verified",
      evidenceRefs: ["external_native"],
      note: null,
    },
  )
})

test("buildCodevalancheAgentStudioProjection reports bound native command evidence for direct Full runs", () => {
  const state: CodevalancheAgentRunState = {
    ...nativeFullProjectionState("run_native_full", [{
      toolCallId: "external_native_full",
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      status: "resolved",
      cancelPolicy: "boundary_only",
      stdout: [],
      stderr: [],
      output: {
        worktreePath: "C:/repo",
        exitCode: 0,
        evidenceCount: 3,
        diffArtifact: {
          artifactId: "diff_native_full",
          format: "unified_diff",
          content: "",
        },
        workspaceMutationAudit: {
          format: "codevalanche.direct_workspace.mutation_audit.v1",
          artifactId: "direct-workspace:run_native_full",
          diffSha256: "a".repeat(64),
          changedPaths: ["src/App.tsx"],
          status: "captured",
        },
      },
    }]),
    evidence: [
      {
        toolCallId: "external_native_full",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        kind: "artifact",
        content: JSON.stringify({
          format: "codevalanche.codex_sdk.event.v1",
          source: "codex_sdk",
          schema: "codevalanche.harness_semantic_event.v1",
          harnessId: "codex",
          eventType: "item/completed",
          stage: "item",
          status: "completed",
          itemId: "command_execution_red",
          itemType: "command_execution",
          details: {
            command: "npm test",
            status: "failed",
            exitCode: 1,
          },
          raw: {
            item: {
              id: "command_execution_red",
              type: "commandExecution",
              command: "npm test",
              status: "failed",
              exitCode: 1,
            },
          },
        }),
      },
      {
        toolCallId: "external_native_full",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        kind: "artifact",
        content: JSON.stringify({
          format: "codevalanche.codex_sdk.event.v1",
          source: "codex_sdk",
          schema: "codevalanche.harness_semantic_event.v1",
          harnessId: "codex",
          eventType: "item/completed",
          stage: "item",
          status: "completed",
          itemId: "command_execution_green",
          itemType: "command_execution",
          details: {
            command: "npm run build",
            status: "completed",
            exitCode: 0,
          },
          raw: {
            item: {
              id: "command_execution_green",
              type: "commandExecution",
              command: "npm run build",
              status: "completed",
              exitCode: 0,
            },
          },
        }),
      },
      {
        toolCallId: "external_native_full",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        kind: "artifact",
        content: JSON.stringify({
          format: "codevalanche.codex_sdk.event.v1",
          source: "codex_sdk",
          schema: "codevalanche.harness_semantic_event.v1",
          harnessId: "codex",
          eventType: "item/completed",
          stage: "item",
          status: "completed",
          itemId: "agent_message_claim",
          itemType: "agent_message",
          summary: "All tests passed.",
          details: {
            text: "All tests passed.",
          },
          raw: {
            item: {
              id: "agent_message_claim",
              type: "agentMessage",
              status: "completed",
              text: "All tests passed.",
            },
          },
        }),
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.externalDiff, null)
  assert.deepEqual(
    projection.proofCard.claims.find((claim) => claim.id === "verification_command"),
    {
      id: "verification_command",
      claim: "Native command execution evidence was captured during the agent run.",
      status: "unknown",
      evidenceRefs: [
        "external_native_full",
        "command_execution_count:2",
        "exit_zero_count:1",
        "nonzero_exit_count:1",
      ],
      note: "2 completed native commands recorded: 1 exited 0; 1 exited non-zero. No explicit verification outcome was bound.",
    },
  )
  assert.equal(projection.proofCard.status, "partial")
})

test("buildCodevalancheAgentStudioProjection rejects native Codex verification whose file changes do not bind the diff", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_native_wrong_path",
    status: "finished",
    toolCalls: [{
      toolCallId: "external_native",
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      status: "resolved",
      cancelPolicy: "boundary_only",
      stdout: [],
      stderr: [],
      output: {
        worktreePath: "C:/repo/.codex-run/external-agent/run_native_wrong_path",
        evidenceCount: 2,
        diffArtifact: {
          artifactId: "diff_native",
          format: "unified_diff",
          content: "diff --git a/src/add.mjs b/src/add.mjs\n--- a/src/add.mjs\n+++ b/src/add.mjs\n@@\n-old\n+new\n",
        },
      },
    }],
    evidence: [
      {
        toolCallId: "external_native",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        kind: "artifact",
        content: JSON.stringify({
          format: "codevalanche.codex_sdk.event.v1",
          source: "codex_sdk",
          schema: "codevalanche.harness_semantic_event.v1",
          harnessId: "codex",
          eventType: "item/completed",
          stage: "item",
          status: "completed",
          itemId: "file_change_1",
          itemType: "file_change",
          details: {
            status: "completed",
            changes: [{ path: "src/other.mjs", kind: "update" }],
          },
          raw: {
            item: {
              id: "file_change_1",
              type: "fileChange",
              status: "completed",
              changes: [{ path: "src/other.mjs", kind: "update" }],
            },
          },
        }),
      },
      {
        toolCallId: "external_native",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        kind: "artifact",
        content: JSON.stringify({
          format: "codevalanche.codex_sdk.event.v1",
          source: "codex_sdk",
          schema: "codevalanche.harness_semantic_event.v1",
          harnessId: "codex",
          eventType: "item/completed",
          stage: "item",
          status: "completed",
          itemId: "command_execution_1",
          itemType: "command_execution",
          details: {
            command: "npm test",
            status: "completed",
            exitCode: 0,
          },
          raw: {
            item: {
              id: "command_execution_1",
              type: "commandExecution",
              command: "npm test",
              status: "completed",
              exitCode: 0,
            },
          },
        }),
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.externalDiffVerified, false)
  assert.deepEqual(
    projection.proofCard.claims.find((claim) => claim.id === "verification_command"),
    {
      id: "verification_command",
      claim: "Verification command completed after the agent run.",
      status: "unverified",
      evidenceRefs: [],
      note: "No build, test, preview, or terminal verification evidence is attached yet.",
    },
  )
})

test("buildCodevalancheAgentStudioProjection keeps verified diff readiness after a later unexecuted verify attempt", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "failed",
    failedReason: "terminal_command_requires_approval",
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "resolved",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
        output: {
          worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          exitCode: 0,
          evidenceCount: 1,
          diffArtifact: {
            artifactId: "diff_external_1",
            format: "unified_diff",
            content: "diff --git a/README_TEST_OWNER.md b/README_TEST_OWNER.md\n--- /dev/null\n+++ b/README_TEST_OWNER.md\n@@\n+one\n",
          },
        },
      },
      {
        toolCallId: "terminal_verified",
        capabilityId: "terminal.exec",
        providerId: "local-terminal",
        status: "resolved",
        cancelPolicy: "non_cancelable_after_start",
        input: {
          command: "git diff --check",
          cwd: "C:/repo/.codex-run/external-agent/run_1",
          externalDiffVerification: {
            approvalId: "external_diff_external_1",
            artifactId: "diff_external_1",
            diffSha256: "abc123",
            worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          },
        },
        stdout: [],
        stderr: [],
        exitCode: 0,
      },
      {
        toolCallId: "terminal_policy_failed",
        capabilityId: "terminal.exec",
        providerId: "local-terminal",
        status: "failed",
        cancelPolicy: "non_cancelable_after_start",
        input: {
          command: "git diff --check",
          cwd: "C:/repo/.codex-run/external-agent/run_1",
          externalDiffVerification: {
            approvalId: "external_diff_external_1",
            artifactId: "diff_external_1",
            diffSha256: "abc123",
            worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          },
        },
        stdout: [],
        stderr: [],
        error: {
          code: "terminal_command_requires_approval",
          message: "terminal_command_requires_approval",
        },
      },
      {
        toolCallId: "terminal_requested",
        capabilityId: "terminal.exec",
        providerId: "local-terminal",
        status: "requested",
        cancelPolicy: "non_cancelable_after_start",
        input: {
          command: "git diff --check",
          cwd: "C:/repo/.codex-run/external-agent/run_1",
          externalDiffVerification: {
            approvalId: "external_diff_external_1",
            artifactId: "diff_external_1",
            diffSha256: "abc123",
            worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          },
        },
        stdout: [],
        stderr: [],
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.externalDiffVerified, true)
  assert.equal(projection.proofCard.status, "failed")
  assert.deepEqual(
    projection.proofCard.claims.find((claim) => claim.id === "verification_command"),
    {
      id: "verification_command",
      claim: "Verification command completed after the agent run.",
      status: "verified",
      evidenceRefs: ["terminal_verified"],
      note: null,
    },
  )
})

test("buildCodevalancheAgentStudioProjection does not mark apply-ready without external diff verification metadata", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "finished",
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "resolved",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
        output: {
          worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          exitCode: 0,
          evidenceCount: 1,
          diffArtifact: {
            artifactId: "diff_external_1",
            format: "unified_diff",
            content: "diff --git a/app/page.tsx b/app/page.tsx\n--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-old\n+new\n",
          },
        },
      },
      {
        toolCallId: "terminal_1",
        capabilityId: "terminal.exec",
        providerId: "local-terminal",
        status: "resolved",
        cancelPolicy: "non_cancelable_after_start",
        input: {
          command: "npm run test:codevalanche-desktop",
          cwd: "C:/repo/.codex-run/external-agent/run_1",
        },
        stdout: ["pass"],
        stderr: [],
        exitCode: 0,
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.externalDiffVerified, false)
  assert.equal(projection.proofCard.status, "verified")
})

test("buildCodevalancheAgentStudioProofCard does not verify a diff with an unrelated terminal command", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "finished",
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "resolved",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
        output: {
          worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          exitCode: 0,
          evidenceCount: 1,
          diffArtifact: {
            artifactId: "diff_external_1",
            format: "unified_diff",
            content: "diff --git a/app/page.tsx b/app/page.tsx\n--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-old\n+new\n",
          },
        },
      },
      {
        toolCallId: "terminal_1",
        capabilityId: "terminal.exec",
        providerId: "local-terminal",
        status: "resolved",
        cancelPolicy: "non_cancelable_after_start",
        input: {
          command: "npm run test:codevalanche-desktop",
          cwd: "C:/repo",
        },
        stdout: ["pass"],
        stderr: [],
        exitCode: 0,
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.externalDiffVerified, false)
  assert.equal(projection.proofCard.status, "partial")
  assert.equal(projection.proofCard.claims.find((claim) => claim.id === "verification_command")?.status, "unverified")
})

test("buildCodevalancheAgentStudioProofCard marks failed verification and redacts secrets", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "running",
    toolCalls: [
      {
        toolCallId: "terminal_1",
        capabilityId: "terminal.exec",
        providerId: "local-terminal",
        status: "failed",
        cancelPolicy: "non_cancelable_after_start",
        stdout: [],
        stderr: [],
        exitCode: 1,
        error: {
          code: "test_failed",
          message: "OPENAI_API_KEY=sk-secret123456 leaked in output",
        },
      },
    ],
  }

  const proofCard = buildCodevalancheAgentStudioProofCard({ state })

  assert.equal(proofCard.status, "failed")
  assert.ok(proofCard.claims.some((claim) => claim.id === "verification_command" && claim.status === "failed"))
  assert.doesNotMatch(JSON.stringify(proofCard), /sk-secret123456/)
  assert.match(JSON.stringify(proofCard), /\[REDACTED\]/)
})

test("buildCodevalancheAgentStudioProofCard prioritizes failed and unverified claims before verified claims", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "finished",
    engine: { selectedModelId: "creator-local:llama3", source: "manual" },
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "resolved",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
        output: {
          worktreePath: "C:/repo/.codex-run/external-agent/run_1",
          exitCode: 0,
          evidenceCount: 0,
          diffArtifact: {
            artifactId: "diff_external_1",
            format: "unified_diff",
            content: "diff --git a/app/page.tsx b/app/page.tsx\n--- a/app/page.tsx\n+++ b/app/page.tsx\n@@\n-old\n+new\n",
          },
        },
      },
      {
        toolCallId: "terminal_1",
        capabilityId: "terminal.exec",
        providerId: "local-terminal",
        status: "failed",
        cancelPolicy: "non_cancelable_after_start",
        input: {
          command: "npm run build",
          cwd: "C:/repo/.codex-run/external-agent/run_1",
        },
        stdout: [],
        stderr: ["build failed"],
        exitCode: 1,
        error: {
          code: "build_failed",
          message: "Build failed",
        },
      },
    ],
  }

  const proofCard = buildCodevalancheAgentStudioProofCard({ state })

  assert.equal(proofCard.status, "failed")
  assert.deepEqual(
    proofCard.claims.map((claim) => [claim.id, claim.status]),
    [
      ["verification_command", "failed"],
      ["external_agent_evidence", "unverified"],
      ["engine_selected", "verified"],
      ["external_diff_artifact", "verified"],
      ["external_diff_paths", "verified"],
    ],
  )
})

test("buildCodevalancheAgentStudioProjection reports running external agent", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "running",
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "running",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.status, "running_external_agent")
  assert.equal(projection.summary, "Run is active.")
  assert.equal(projection.runningExternalToolCallId, "external_1")
  assert.equal(projection.externalDiff, null)
})

test("buildCodevalancheAgentStudioProjection explains cancel waiting on a safe boundary", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "cancel_requested",
    cancelRequested: true,
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "running",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.status, "cancel_requested")
  assert.equal(projection.cancellation.requested, true)
  assert.equal(projection.cancellation.phase, "waiting_safe_boundary")
  assert.equal(projection.cancellation.boundaryLabel, "Waiting for safe boundary")
  assert.match(projection.cancellation.detail || "", /external_agent\.run is running/)
})

test("buildCodevalancheAgentStudioProjection explains non-cancelable active tools honestly", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "cancel_requested",
    cancelRequested: true,
    toolCalls: [
      {
        toolCallId: "terminal_1",
        capabilityId: "terminal.exec",
        providerId: "local-terminal",
        status: "running",
        cancelPolicy: "non_cancelable_after_start",
        stdout: [],
        stderr: [],
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.cancellation.phase, "waiting_non_cancelable_boundary")
  assert.equal(projection.cancellation.boundaryLabel, "Non-cancelable after start")
  assert.match(projection.cancellation.detail || "", /past its interrupt boundary/)
})

test("buildCodevalancheAgentStudioProjection explains cancel with pending diff review as discard flow", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "cancel_requested",
    cancelRequested: true,
    toolCalls: [
      {
        toolCallId: "external_1",
        capabilityId: "external_agent.run",
        providerId: "external-agent",
        status: "resolved",
        cancelPolicy: "boundary_only",
        stdout: [],
        stderr: [],
        output: {
          worktreePath: "C:/repo/.codex-run/run_1",
          diffArtifact: {
            artifactId: "diff_1",
            format: "unified_diff",
            content: [
              "diff --git a/app/page.tsx b/app/page.tsx",
              "--- a/app/page.tsx",
              "+++ b/app/page.tsx",
              "@@ -1 +1 @@",
              "-before",
              "+after",
            ].join("\n"),
          },
        },
      },
    ],
    evidence: [
      {
        id: "evidence_1",
        kind: "external_diff",
        toolCallId: "external_1",
        artifactId: "diff_1",
        summary: "External diff produced.",
        ref: "codevalanche-agent.diff",
      },
    ],
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.cancellation.phase, "diff_review_pending")
  assert.equal(projection.cancellation.boundaryLabel, "Diff review pending")
  assert.match(projection.cancellation.detail || "", /Reject the proposed diff to discard the sandbox/)
  assert.match(projection.cancellation.detail || "", /workspace is unchanged until Apply/)
})

test("buildCodevalancheAgentStudioProjection reports cancelled as completed stop boundary", () => {
  const state: CodevalancheAgentRunState = {
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_1",
    status: "cancelled",
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.status, "cancelled")
  assert.equal(projection.cancellation.requested, false)
  assert.equal(projection.cancellation.phase, "cancelled")
  assert.equal(projection.cancellation.boundaryLabel, "Cancelled")
  assert.match(projection.cancellation.detail || "", /safe boundary/)
})

test("extractChangedPathsFromUnifiedDiff supports creates deletes and renames", () => {
  const diff = [
    "diff --git a/app/old.tsx b/app/new.tsx",
    "similarity index 82%",
    "rename from app/old.tsx",
    "rename to app/new.tsx",
    "--- a/app/deleted.tsx",
    "+++ /dev/null",
    "--- /dev/null",
    "+++ b/app/created.tsx",
  ].join("\n")

  assert.deepEqual(extractChangedPathsFromUnifiedDiff(diff), [
    "app/old.tsx",
    "app/new.tsx",
    "app/deleted.tsx",
    "app/created.tsx",
  ])
})

test("extractChangedPathsFromUnifiedDiff decodes Git C-quoted octal paths exactly like Git", () => {
  const diff = String.raw`diff --git "a/.cr\145ator/f1-probe.txt" "b/.cr\145ator/f1-probe.txt"
new file mode 100644
--- /dev/null
+++ "b/.cr\145ator/f1-probe.txt"
@@ -0,0 +1 @@
+owned
`

  assert.deepEqual(extractChangedPathsFromUnifiedDiff(diff), [
    ".creator/f1-probe.txt",
  ])
})

test("buildCodevalancheAgentStudioProjection preserves non-exclusive native Full workspace evidence", () => {
  const state = nativeFullProjectionState("run_native_full_overlap", [{
      toolCallId: "external_native_full_overlap",
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      status: "resolved",
      cancelPolicy: "boundary_only",
      stdout: [],
      stderr: [],
      output: {
        workspaceMutationAudit: {
          format: "codevalanche.direct_workspace.mutation_audit.v1",
          artifactId: "direct-workspace:run_native_full_overlap",
          diffSha256: "a".repeat(64),
          changedPaths: ["app/page.tsx"],
          status: "captured",
          overlap: {
            concurrent: true,
            peerRunIds: ["run_peer"],
            attribution: "workspace_observed_not_exclusive",
          },
        },
      },
    }])

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.deepEqual(projection.workspaceMutationAudit?.overlap, {
    concurrent: true,
    peerRunIds: ["run_peer"],
    peerRunIdTotal: 1,
    peerRunIdReturned: 1,
    peerRunIdsTruncated: false,
    attribution: "workspace_observed_not_exclusive",
  })
})

test("buildCodevalancheAgentStudioProjection preserves a safe review preview for native Full workspace changes", () => {
  const unifiedDiffPreview = [
    "diff --git a/src/add.mjs b/src/add.mjs",
    "--- a/src/add.mjs",
    "+++ b/src/add.mjs",
    "@@ -1 +1 @@",
    "-export const token = 'sk-secret123456'",
    "+export const token = 'safe'",
    "",
  ].join("\n")
  const state = nativeFullProjectionState("run_native_full_preview", [{
      toolCallId: "external_native_full_preview",
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      status: "resolved",
      cancelPolicy: "boundary_only",
      stdout: [],
      stderr: [],
      output: {
        workspaceMutationAudit: {
          format: "codevalanche.direct_workspace.mutation_audit.v1",
          artifactId: "direct-workspace:run_native_full_preview",
          diffSha256: sha256Text(unifiedDiffPreview),
          changedPaths: ["src/add.mjs"],
          status: "captured",
          unifiedDiffPreview,
          unifiedDiffPreviewSha256: sha256Text(unifiedDiffPreview),
          previewTruncated: false,
          addedLineCount: 1,
          deletedLineCount: 1,
        },
      },
    }])

  const projection = buildCodevalancheAgentStudioProjection({ state })

  assert.equal(projection.workspaceMutationAudit?.previewTruncated, false)
  assert.equal(projection.workspaceMutationAudit?.addedLineCount, 1)
  assert.equal(projection.workspaceMutationAudit?.deletedLineCount, 1)
  assert.match(projection.workspaceMutationAudit?.unifiedDiffPreview || "", /\[REDACTED\]/)
  assert.doesNotMatch(projection.workspaceMutationAudit?.unifiedDiffPreview || "", /sk-secret123456/)
})

test("buildCodevalancheAgentStudioProjection drops malformed or oversized overlap peer ids", () => {
  const state = nativeFullProjectionState("run_native_full_overlap_invalid", [{
      toolCallId: "external_native_full_overlap_invalid",
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      status: "resolved",
      cancelPolicy: "boundary_only",
      stdout: [],
      stderr: [],
      output: {
        workspaceMutationAudit: {
          format: "codevalanche.direct_workspace.mutation_audit.v1",
          artifactId: "direct-workspace:run_native_full_overlap_invalid",
          diffSha256: "a".repeat(64),
          changedPaths: ["app/page.tsx"],
          status: "captured",
          overlap: {
            concurrent: true,
            peerRunIds: Array.from({ length: 9 }, (_, index) => `run_peer_${index}`),
            attribution: "workspace_observed_not_exclusive",
          },
        },
      },
    }])

  assert.equal(buildCodevalancheAgentStudioProjection({ state }).workspaceMutationAudit?.overlap, undefined)
})

test("buildCodevalancheAgentStudioProjection rejects direct-workspace audits bound to another run or capability", () => {
  const validPreview = [
    "diff --git a/src/add.mjs b/src/add.mjs",
    "--- a/src/add.mjs",
    "+++ b/src/add.mjs",
    "@@ -1 +1 @@",
    "-old",
    "+new",
  ].join("\n")
  const validAudit = {
    format: "codevalanche.direct_workspace.mutation_audit.v1",
    artifactId: "direct-workspace:run_bound",
    diffSha256: sha256Text(validPreview),
    changedPaths: ["src/add.mjs"],
    status: "captured",
    unifiedDiffPreview: validPreview,
    unifiedDiffPreviewSha256: sha256Text(validPreview),
    previewTruncated: false,
    addedLineCount: 1,
    deletedLineCount: 1,
  }
  const toolCall: CodevalancheAgentRunState["toolCalls"][number] = {
    toolCallId: "external_native_full_bound",
    capabilityId: "external_agent.run",
    providerId: "external-agent",
    status: "resolved",
    cancelPolicy: "boundary_only",
    stdout: [],
    stderr: [],
    output: { workspaceMutationAudit: validAudit },
  }

  assert.ok(buildCodevalancheAgentStudioProjection({
    state: nativeFullProjectionState("run_bound", [toolCall]),
  }).workspaceMutationAudit)

  const invalidStates: CodevalancheAgentRunState[] = [
    nativeFullProjectionState("run_other", [toolCall]),
    nativeFullProjectionState("run_bound", [{
      ...toolCall,
      capabilityId: "fs.edit_file",
    }]),
  ]
  for (const state of invalidStates) {
    assert.equal(buildCodevalancheAgentStudioProjection({ state }).workspaceMutationAudit, null)
  }
})

test("buildCodevalancheAgentStudioProjection accepts a closed native workspace observation bound to the actual run and diff", () => {
  const runId = "run_native_workspace_observation"
  const workspaceId = `workspace_${runId}`
  const executionMode = { contractId: "codex", value: ":read-only", native: { permissions: ":read-only" } }
  const unifiedDiff = [
    "diff --git a/src/shared.ts b/src/shared.ts",
    "--- a/src/shared.ts",
    "+++ b/src/shared.ts",
    "@@ -1 +1 @@",
    "-export const value = 1",
    "+export const value = 2",
    "",
  ].join("\n")
  const state = nativeFullProjectionState(runId, [{
    toolCallId: "external_native_observation",
    capabilityId: "external_agent.run",
    providerId: "external-agent",
    status: "resolved",
    cancelPolicy: "boundary_only",
    stdout: [],
    stderr: [],
    input: {
      workspaceRoot: "C:/repo",
      selectedModelId: "codex:gpt-6-luna",
      nativePermission: executionMode,
    },
    output: {
      worktreePath: "C:/repo",
      exitCode: 0,
      evidenceCount: 1,
      diffArtifact: { artifactId: `codex-cli:${runId}`, format: "unified_diff", content: unifiedDiff },
      workspaceMutationAudit: {
        format: "codevalanche.native_workspace_observation.v1",
        artifactId: `native-observation:${runId}`,
        workspaceId,
        executionMode,
        diffSha256: sha256Text(unifiedDiff),
        changedPaths: ["src/shared.ts"],
        status: "captured",
        overlap: {
          concurrent: true,
          peerRunIds: ["run_writer"],
          peerRunIdTotal: 1,
          peerRunIdReturned: 1,
          peerRunIdsTruncated: false,
          attribution: "workspace_observed_not_exclusive",
        },
      },
    },
  }])
  state.workspace = { id: workspaceId, rootRef: "local:C:/repo", conversationId: "conversation_readonly" }
  state.permissionMode = "ask"
  state.fullAccessAuthority = null
  state.engine = {
    selectedModelId: "codex:gpt-6-luna",
    source: "manual",
    modelChoice: { connectionId: "codex-connection", driverId: "codex", modelId: "gpt-6-luna", harnessId: "codex" },
  }

  const projection = buildCodevalancheAgentStudioProjection({ state })
  assert.equal(projection.workspaceMutationAudit?.status, "captured")
  assert.equal(projection.workspaceMutationAudit?.workspaceId, workspaceId)
  assert.deepEqual(projection.workspaceMutationAudit?.executionMode, executionMode)
  assert.deepEqual(projection.workspaceMutationAudit?.changedPaths, ["src/shared.ts"])
  assert.deepEqual(projection.workspaceMutationAudit?.overlap, {
    concurrent: true,
    peerRunIds: ["run_writer"],
    peerRunIdTotal: 1,
    peerRunIdReturned: 1,
    peerRunIdsTruncated: false,
    attribution: "workspace_observed_not_exclusive",
  })

  const toolCall = state.toolCalls.find((candidate) => candidate.capabilityId === "external_agent.run")!
  const validAudit = (toolCall.output as { workspaceMutationAudit: Record<string, unknown> }).workspaceMutationAudit
  const invalidAudits = [
    { ...validAudit, workspaceId: "workspace_other" },
    { ...validAudit, artifactId: "native-observation:run_other" },
    { ...validAudit, diffSha256: "0".repeat(64) },
    {
      ...validAudit,
      executionMode: { contractId: "codex", value: "workspace-write", native: { permissions: "workspace-write" } },
    },
    {
      ...validAudit,
      overlap: {
        concurrent: "possible",
        peerRunIds: ["run_writer"],
        peerRunIdTotal: 1,
        peerRunIdReturned: 1,
        peerRunIdsTruncated: false,
        attribution: "workspace_observed_not_exclusive",
      },
    },
  ]
  for (const invalidAudit of invalidAudits) {
    const candidate = structuredClone(state)
    const candidateTool = candidate.toolCalls.find((item) => item.capabilityId === "external_agent.run")!
    candidateTool.output = { ...(candidateTool.output as Record<string, unknown>), workspaceMutationAudit: invalidAudit }
    assert.equal(buildCodevalancheAgentStudioProjection({ state: candidate }).workspaceMutationAudit, null)
  }
})

test("buildCodevalancheAgentStudioProjection rejects malformed native Full audit identity and path invariants", () => {
  const validAudit = {
    format: "codevalanche.direct_workspace.mutation_audit.v1",
    artifactId: "direct-workspace:run_invariants",
    diffSha256: "a".repeat(64),
    changedPaths: ["src/add.mjs"],
    status: "captured",
  }
  const invalidAudits = [
    { ...validAudit, diffSha256: "not-a-sha" },
    { ...validAudit, changedPaths: [] },
    { ...validAudit, changedPaths: ["../outside.txt"] },
    { ...validAudit, changedPaths: ["C:\\Users\\dev\\secret.txt"] },
    { ...validAudit, changedPaths: ["C:outside.txt"] },
    { ...validAudit, status: "no_changes", diffSha256: "a".repeat(64), changedPaths: [] },
  ]

  for (const [index, audit] of invalidAudits.entries()) {
    const state = nativeFullProjectionState("run_invariants", [{
      toolCallId: `external_native_full_invalid_${index}`,
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      status: "resolved",
      cancelPolicy: "boundary_only",
      stdout: [],
      stderr: [],
      output: { workspaceMutationAudit: audit },
    }])
    assert.equal(buildCodevalancheAgentStudioProjection({ state }).workspaceMutationAudit, null)
  }
})

test("buildCodevalancheAgentStudioProjection bounds a single-line native Full preview by bytes", () => {
  const hugePreview = [
    "diff --git a/src/large.txt b/src/large.txt",
    "--- /dev/null",
    "+++ b/src/large.txt",
    "@@ -0,0 +1 @@",
    `+${"x".repeat(100_000)}`,
  ].join("\n")
  const state = nativeFullProjectionState("run_native_full_bytes", [{
    toolCallId: "external_native_full_bytes",
    capabilityId: "external_agent.run",
    providerId: "external-agent",
    status: "resolved",
    cancelPolicy: "boundary_only",
    stdout: [],
    stderr: [],
    output: {
      workspaceMutationAudit: {
        format: "codevalanche.direct_workspace.mutation_audit.v1",
        artifactId: "direct-workspace:run_native_full_bytes",
        diffSha256: sha256Text(hugePreview),
        changedPaths: ["src/large.txt"],
        status: "captured",
        unifiedDiffPreview: hugePreview,
        unifiedDiffPreviewSha256: sha256Text(hugePreview),
        previewTruncated: false,
        addedLineCount: 1,
        deletedLineCount: 0,
      },
    },
  }])

  const preview = buildCodevalancheAgentStudioProjection({ state }).workspaceMutationAudit
  assert.ok(preview)
  assert.equal(preview.previewTruncated, true)
  assert.ok(Buffer.byteLength(preview.unifiedDiffPreview || "", "utf8") <= 65_536)
})

test("buildCodevalancheAgentStudioProjection rejects non-truncated previews that do not exactly bind content paths and counts", () => {
  const unifiedDiffPreview = [
    "diff --git a/src/exact.txt b/src/exact.txt",
    "--- a/src/exact.txt",
    "+++ b/src/exact.txt",
    "@@ -1 +1 @@",
    "-before",
    "+after",
  ].join("\n")
  const validAudit = {
    format: "codevalanche.direct_workspace.mutation_audit.v1",
    artifactId: "direct-workspace:run_exact_preview",
    diffSha256: sha256Text(unifiedDiffPreview),
    changedPaths: ["src/exact.txt"],
    status: "captured",
    unifiedDiffPreview,
    unifiedDiffPreviewSha256: sha256Text(unifiedDiffPreview),
    previewTruncated: false,
    addedLineCount: 1,
    deletedLineCount: 1,
  }
  const invalidAudits = [
    { ...validAudit, diffSha256: "b".repeat(64) },
    { ...validAudit, unifiedDiffPreviewSha256: "b".repeat(64) },
    { ...validAudit, changedPaths: ["src/claimed.txt"] },
    { ...validAudit, addedLineCount: 2 },
    { ...validAudit, deletedLineCount: 0 },
    { ...validAudit, unifiedDiffPreview: unifiedDiffPreview.replace("+after", "+tampered") },
  ]

  for (const [index, audit] of invalidAudits.entries()) {
    const state = nativeFullProjectionState("run_exact_preview", [{
      toolCallId: `external_exact_preview_${index}`,
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      status: "resolved",
      cancelPolicy: "boundary_only",
      stdout: [],
      stderr: [],
      output: { workspaceMutationAudit: audit },
    }])
    assert.equal(buildCodevalancheAgentStudioProjection({ state }).workspaceMutationAudit, null)
  }
})

test("buildCodevalancheAgentStudioProjection accepts only digest-bound truncated preview subsets with honest visible counts", () => {
  const unifiedDiffPreview = [
    "diff --git a/src/visible.txt b/src/visible.txt",
    "--- a/src/visible.txt",
    "+++ b/src/visible.txt",
    "@@ -1 +1 @@",
    "-before",
    "+after",
  ].join("\n")
  const validAudit = {
    format: "codevalanche.direct_workspace.mutation_audit.v1",
    artifactId: "direct-workspace:run_truncated_preview",
    diffSha256: sha256Text(`${unifiedDiffPreview}\ndiff --git a/src/hidden.txt b/src/hidden.txt`),
    changedPaths: ["src/visible.txt", "src/hidden.txt"],
    status: "captured",
    unifiedDiffPreview,
    unifiedDiffPreviewSha256: sha256Text(unifiedDiffPreview),
    previewTruncated: true,
    addedLineCount: 4,
    deletedLineCount: 3,
  }
  const project = (audit: Record<string, unknown>) => buildCodevalancheAgentStudioProjection({
    state: nativeFullProjectionState("run_truncated_preview", [{
      toolCallId: "external_truncated_preview",
      capabilityId: "external_agent.run",
      providerId: "external-agent",
      status: "resolved",
      cancelPolicy: "boundary_only",
      stdout: [],
      stderr: [],
      output: { workspaceMutationAudit: audit },
    }]),
  }).workspaceMutationAudit

  assert.ok(project(validAudit))
  const invalidAudits = [
    { ...validAudit, unifiedDiffPreviewSha256: "b".repeat(64) },
    { ...validAudit, changedPaths: ["src/hidden.txt"] },
    { ...validAudit, addedLineCount: 0 },
    { ...validAudit, deletedLineCount: 0 },
    {
      ...validAudit,
      unifiedDiffPreview: unifiedDiffPreview.replaceAll("src/visible.txt", "src/unclaimed.txt"),
      unifiedDiffPreviewSha256: sha256Text(
        unifiedDiffPreview.replaceAll("src/visible.txt", "src/unclaimed.txt"),
      ),
    },
  ]
  for (const audit of invalidAudits) {
    assert.equal(project(audit), null)
  }
})

test("redactCodevalancheAgentStudioProjectionText removes common secret shapes", () => {
  const result = redactCodevalancheAgentStudioProjectionText("OPENAI_API_KEY=sk-secret123456 ghp_token123456")

  assert.doesNotMatch(result, /sk-secret123456/)
  assert.doesNotMatch(result, /ghp_token123456/)
  assert.match(result, /\[REDACTED\]/)
})

function nativeFullProjectionState(
  runId: string,
  toolCalls: CodevalancheAgentRunState["toolCalls"],
): CodevalancheAgentRunState {
  const workspaceId = `workspace_${runId}`
  return {
    ...createEmptyCodevalancheChatKernelState(),
    runId,
    status: "finished",
    workspace: {
      id: workspaceId,
      rootRef: "local:C:/repo",
      conversationId: `conversation_${runId}`,
    },
    permissionMode: "full",
    fullAccessAuthority: {
      kind: "codevalanche.studio.full-access-authority.v1",
      tenantId: "local-dev",
      userId: "local-user",
      workspaceId,
      policyRevision: 1,
      policyUpdatedAt: "2026-08-01T10:00:00.000Z",
      derivation: {
        method: "studio.permission-policy.full-access",
        inputs: [{ kind: "studio-permission-policy", ref: `${workspaceId}@1` }],
        outcome: "verified",
      },
    },
    toolCalls,
  }
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

function event(runId: string, seq: number, kind: CodevalancheAgentEvent["kind"], payload: unknown): CodevalancheAgentEvent {
  return {
    v: 1,
    runId,
    seq,
    ts: `2026-06-03T18:00:0${seq}.000Z`,
    kind,
    payloadV: 1,
    payload,
  }
}

/**
 * Measured on 0.2.6481, 2026-09-04: a Codex run on a local model failed with
 * the API error body verbatim in the transcript, truncated mid-key. The
 * sentence inside the body is what the user needs; the code stays for the
 * bug report.
 */
test("formatCodevalancheAgentUserFacingError reads the sentence out of a JSON error body", () => {
  const body = JSON.stringify({
    error: {
      code: "context_window_exceeded",
      effectiveContextTokens: 8192,
      message: "The prompt is 8916 tokens, which does not fit this model's effective context window of 8192 tokens. Shorten the prompt or load the model with a larger context.",
      requestedTokens: 8916,
    },
  })
  const shown = formatCodevalancheAgentUserFacingError(body)
  assert.match(shown, /^The prompt is 8916 tokens, which does not fit/u)
  assert.match(shown, /\(context_window_exceeded\)$/u)
  assert.doesNotMatch(shown, /effectiveContextTokens/u, "no raw keys reach the user")

  // A labelled body ("API Error: 400 {...}") and a flat {"message"} body both read the same way.
  assert.match(formatCodevalancheAgentUserFacingError(`API Error: 400 ${body}`), /^The prompt is 8916 tokens/u)
  assert.equal(formatCodevalancheAgentUserFacingError(JSON.stringify({ message: "Plain body message." })), "Plain body message.")
  // Plain text is untouched.
  assert.equal(formatCodevalancheAgentUserFacingError("claude exited with code 2."), "claude exited with code 2.")
})

test("live defect 3: what the guard saw a run delete or empty reaches the projection as data", () => {
  const writeSafety = {
    format: "codevalanche.external_agent.workspace_write_safety.v1",
    baselineCaptured: true,
    headMovedDuringRun: false,
    createdPaths: [],
    rewrittenPaths: [],
    restoredEmptiedPaths: [{ path: "index.html", restoredBytes: 1_536 }, { path: "bad.html", restoredBytes: -1 }],
    unrestoredEmptiedPaths: [{ path: "draft.md", reason: "never_committed" }, { path: "art.psd", reason: "left_to_git" }, { path: "odd.md", reason: "guess" }],
    deletedPaths: ["notes.txt", 42],
    deletedTrackedPaths: ["src/app/components/layout/AppLayout.tsx"],
    unobservedIgnoredPaths: [],
  }
  const toolCall = (output: Record<string, unknown>): CodevalancheAgentRunState["toolCalls"][number] => ({
    toolCallId: "external_file_safety",
    capabilityId: "external_agent.run",
    providerId: "external-agent",
    status: "resolved",
    cancelPolicy: "boundary_only",
    stdout: [],
    stderr: [],
    output,
  })
  const projection = buildCodevalancheAgentStudioProjection({
    state: nativeFullProjectionState("run_file_safety", [toolCall({ workspaceWriteSafety: writeSafety })]),
  })
  // Malformed entries (a negative byte count, an unknown reason, a non-path)
  // are skipped, never guessed at.
  assert.deepEqual(projection.runFileSafety, [
    { kind: "emptied_restored", path: "index.html", restoredBytes: 1_536 },
    { kind: "emptied_unrestored", path: "draft.md", reason: "never_committed" },
    { kind: "emptied_unrestored", path: "art.psd", reason: "left_to_git" },
    { kind: "deleted_untracked", path: "notes.txt" },
    { kind: "deleted_tracked", path: "src/app/components/layout/AppLayout.tsx" },
  ])
  // A guard that took no baseline observed nothing; a quiet run, and a run of
  // a build that wrote no report, carry no field at all.
  for (const output of [
    { workspaceWriteSafety: { ...writeSafety, baselineCaptured: false } },
    { workspaceWriteSafety: { ...writeSafety, restoredEmptiedPaths: [], unrestoredEmptiedPaths: [], deletedPaths: [], deletedTrackedPaths: [] } },
    {},
  ]) {
    const quiet = buildCodevalancheAgentStudioProjection({ state: nativeFullProjectionState("run_file_safety", [toolCall(output)]) })
    assert.equal(Object.hasOwn(quiet, "runFileSafety"), false)
  }
})

// Owner, 11 Oct 2026 (EXE 0.2.9132): a running Claude Opus conversation drew
// the Codex mark after the owner picked a Codex model in ANOTHER conversation
// and came back. The live row had nothing of the run's own to read, so it
// named whatever the composer showed. The run record already carries the exact
// binding it was started with; the projection hands that driver to the UI.
test("the projection names the provider the RUN was bound to, from its own record", () => {
  const runningWith = (engine: CodevalancheAgentRunState["engine"]): CodevalancheAgentRunState => ({
    ...createEmptyCodevalancheChatKernelState(),
    runId: "run_identity",
    status: "running",
    engine,
  })
  const claude = buildCodevalancheAgentStudioProjection({ state: runningWith({
    selectedModelId: "claude:claude-opus-5-5",
    source: "manual",
    modelChoice: { connectionId: "claude-account", driverId: "anthropic-cli", modelId: "claude-opus-5-5", harnessId: "claude-code" },
  }) })
  assert.equal(claude.runProviderDriverId, "anthropic-cli")
  // A Codex-provider run whose model id carries the vendor's prefix: the
  // binding's driver decides, not the prefix.
  const codex = buildCodevalancheAgentStudioProjection({ state: runningWith({
    selectedModelId: "openai:gpt-6-sol",
    source: "manual",
    modelChoice: { connectionId: "codex-account", driverId: "codex", modelId: "gpt-6-sol", harnessId: "codex" },
  }) })
  assert.equal(codex.runProviderDriverId, "codex")
  // A legacy run with no exact binding, and a binding naming no known driver,
  // carry no claim at all: unknown is never re-derived from a model-id prefix.
  for (const engine of [
    { selectedModelId: "codex:gpt-5.4", source: "manual" as const },
    { selectedModelId: "claude:claude-opus-5-5", source: "manual" as const,
      modelChoice: { connectionId: "x", driverId: "not-a-driver", modelId: "claude-opus-5-5" } },
    null,
  ]) {
    const unknown = buildCodevalancheAgentStudioProjection({ state: runningWith(engine) })
    assert.equal(Object.hasOwn(unknown, "runProviderDriverId"), false, JSON.stringify(engine))
  }
})

/** The history over a flat log, each run's state at head standing in for the engine's read (P09 P8). */
function historyFromJournal(
  events: CodevalancheAgentEvent[],
  input: { workspaceRoot?: string | null; capabilityId?: string | null } = {},
) {
  return buildCodevalancheAgentStudioRunHistory(events, {
    ...input,
    readStateAtHead: (runId) => engineRunState(events.filter((event) => event.runId === runId)),
  })
}
