import assert from "node:assert/strict"
import test from "node:test"
import { ClaudeCliModelIdValidationError } from "../lib/desktop/claudeCliInvocationIdentity.ts"

import {
  buildCodevalancheAgentFsListDirProviderRequest,
  buildCodevalancheAgentFsReadFileProviderRequest,
  buildCodevalancheAgentGitDiffProviderRequest,
  buildCodevalancheAgentGitStatusProviderRequest,
  buildCodevalancheAgentRunEngineMetadata,
  buildCodevalancheAgentTerminalExecRiskKey,
  buildCodevalancheAgentVerifiedPermissionMarker,
  buildCodevalancheAgentToolResolvedEventFromProviderResult,
  CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY,
  CODEVALANCHE_AGENT_TOOL_OUTPUT_MAX_CHARS,
  CODEVALANCHE_AGENT_TOOL_OUTPUT_MAX_CHUNKS,
  CODEVALANCHE_AGENT_FS_LIST_DIR_CAPABILITY,
  CODEVALANCHE_AGENT_FS_READ_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_GIT_DIFF_CAPABILITY,
  CODEVALANCHE_AGENT_GIT_STATUS_CAPABILITY,
  assertCodevalancheAgentCapabilityPermitted,
  createEmptyCodevalancheAgentRunState,
  decideCodevalancheAgentNextActions,
  hasCodevalancheAgentVerifiedPermissionMarker,
  requiresCodevalancheAgentVerifiedPermissionMarker,
  reduceCodevalancheAgentRunState,
  replayCodevalancheAgentRun,
  upcastCodevalancheAgentEvent,
  validateCodevalancheAgentEventLog,
  type CodevalancheAgentEvent,
} from "../lib/agent/codevalancheAgentPlatformKernel.ts"

const started: CodevalancheAgentEvent = {
  v: 1,
  runId: "run_1",
  seq: 1,
  ts: "2026-06-03T10:00:00.000Z",
  kind: "run.started",
  payloadV: 1,
  payload: {
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
  },
}

test("run.started initializes identity and permission snapshot", () => {
  const state = reduceCodevalancheAgentRunState(createEmptyCodevalancheAgentRunState(), started)

  assert.equal(state.runId, "run_1")
  assert.equal(state.status, "running")
  assert.equal(state.actor?.id, "local-user")
  assert.equal(state.workspace?.rootRef, "local:C:/repo")
  assert.deepEqual(state.permissionSnapshot, [{ scope: "fs.read", grant: "auto", boundary: "run" }])
  assert.deepEqual(state.effectivePermissions, state.permissionSnapshot)
  assert.equal(state.permissionMode, "ask")
})

test("run.started replays explicit Full mode while legacy events remain Ask", () => {
  const explicit = reduceCodevalancheAgentRunState(createEmptyCodevalancheAgentRunState(), {
    ...started,
    payload: {
      ...(started.payload as Record<string, unknown>),
      permissionMode: "full",
    },
  })
  const legacy = reduceCodevalancheAgentRunState(createEmptyCodevalancheAgentRunState(), started)

  assert.equal(explicit.permissionMode, "full")
  assert.equal(legacy.permissionMode, "ask")
})

test("run.started preserves selected engine metadata for replay projections", () => {
  const state = reduceCodevalancheAgentRunState(createEmptyCodevalancheAgentRunState(), {
    ...started,
    payload: {
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: "workspace_1", rootRef: "local:C:/repo" },
      engine: { selectedModelId: "creator-local:llama3", source: "manual" },
      permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }],
    },
  })

  assert.deepEqual(state.engine, { selectedModelId: "creator-local:llama3", source: "manual" })
})


test("buildCodevalancheAgentRunEngineMetadata classifies local remote and routed cost posture", () => {
  assert.deepEqual(buildCodevalancheAgentRunEngineMetadata({
    selectedModelId: "creator-local:llama3",
    source: "manual",
  }), {
    selectedModelId: "creator-local:llama3",
    source: "manual",
    providerId: "creator-local",
    engineKind: "local",
    costPosture: "local_runtime",
    privacyPosture: "local_private",
  })
  assert.deepEqual(buildCodevalancheAgentRunEngineMetadata({
    selectedModelId: "openai:gpt-5.5",
    source: "manual",
  }), {
    selectedModelId: "openai:gpt-5.5",
    source: "manual",
    providerId: "openai",
    engineKind: "remote",
    costPosture: "provider_billing",
    privacyPosture: "remote_api",
  })
  assert.deepEqual(buildCodevalancheAgentRunEngineMetadata({
    selectedModelId: "codex:gpt-5.4",
    source: "manual",
  }), {
    selectedModelId: "codex:gpt-5.4",
    source: "manual",
    providerId: "codex",
    engineKind: "remote",
    costPosture: "provider_billing",
    privacyPosture: "remote_api",
  })
  assert.deepEqual(buildCodevalancheAgentRunEngineMetadata({
    selectedModelId: "claude:haiku",
    source: "manual",
  }), {
    selectedModelId: "claude:haiku",
    source: "manual",
    providerId: "anthropic-cli",
    engineKind: "remote",
    costPosture: "provider_billing",
    privacyPosture: "remote_api",
  })
  assert.deepEqual(buildCodevalancheAgentRunEngineMetadata({
    selectedModelId: "auto",
    source: "default",
  }), {
    selectedModelId: "auto",
    source: "default",
    providerId: "auto",
    engineKind: "auto",
    costPosture: "routed",
    privacyPosture: "routed",
  })
})

test("engine metadata refuses raw unsafe Claude ids before trimming known or future selections", () => {
  for (const selectedModelId of [
    "claude:--dangerously-skip-permissions", "anthropic-cli:-x", "claude:future model",
    " claude:claude-opus-5", "claude:claude-opus-5 ", "claude:claude-opus-5\r\n", "claude:future\u0000model",
  ]) {
    assert.throws(() => buildCodevalancheAgentRunEngineMetadata({ selectedModelId }), ClaudeCliModelIdValidationError)
  }
  const selectedModelId = "claude:Future_Model.v6:build-20261006+Case"
  assert.equal(buildCodevalancheAgentRunEngineMetadata({ selectedModelId })?.selectedModelId, selectedModelId)
  assert.equal(buildCodevalancheAgentRunEngineMetadata({ selectedModelId: " auto " })?.selectedModelId, "auto")
  assert.equal(buildCodevalancheAgentRunEngineMetadata({ selectedModelId: " codex:gpt-5.6 " })?.selectedModelId, "codex:gpt-5.6")
  assert.equal(buildCodevalancheAgentRunEngineMetadata({ selectedModelId: "" }), undefined)
})

test("engine metadata never reports a bare model id as its own provider", () => {
  // The previous reading split on ":" and returned the whole string when there
  // was no colon, so a denamespaced ledger id produced
  // providerId: "gpt-5.4" — a provider that names nothing, and one no other
  // surface would recognise. An id that names no driver reports "unknown",
  // which this surface already used for an unrecognised prefix.
  for (const bareModelId of ["gpt-5.4", "claude-sonnet-5", "qwen2.5-coder"]) {
    const engine = buildCodevalancheAgentRunEngineMetadata({
      selectedModelId: bareModelId,
      source: "manual",
    })
    assert.equal(engine?.providerId, "unknown", bareModelId)
    assert.equal(engine?.engineKind, "unknown", bareModelId)
    assert.equal(engine?.costPosture, "unknown", bareModelId)
    assert.equal(engine?.privacyPosture, "unknown", bareModelId)
    // The id the user actually selected is still reported verbatim.
    assert.equal(engine?.selectedModelId, bareModelId, bareModelId)
  }
})

test("engine metadata refuses to invent a provider from an unregistered prefix", () => {
  const engine = buildCodevalancheAgentRunEngineMetadata({
    selectedModelId: "acme:some-model",
    source: "manual",
  })
  assert.equal(engine?.providerId, "unknown")
  assert.equal(engine?.engineKind, "unknown")
  // A registered prefix with an empty suffix is not a usable selection.
  assert.equal(
    buildCodevalancheAgentRunEngineMetadata({ selectedModelId: "codex:", source: "manual" })?.providerId,
    "unknown",
  )
})

test("engine metadata reads both auto sentinels as a routed run", () => {
  // "codevalanche-auto" is the spelling the settings default and the model picker
  // persist; it previously fell through to engineKind "unknown" and reported
  // costPosture "unknown" for a run that is routed.
  for (const sentinel of ["auto", "codevalanche-auto", "CODEVALANCHE-AUTO"]) {
    const engine = buildCodevalancheAgentRunEngineMetadata({
      selectedModelId: sentinel,
      source: "default",
    })
    assert.equal(engine?.providerId, "auto", sentinel)
    assert.equal(engine?.engineKind, "auto", sentinel)
    assert.equal(engine?.costPosture, "routed", sentinel)
    assert.equal(engine?.privacyPosture, "routed", sentinel)
  }
})

test("engine metadata matches the driver prefix case-insensitively", () => {
  for (const [modelId, providerId] of [
    ["OpenAI:gpt-5.5", "openai"],
    ["CLAUDE:claude-sonnet-5", "anthropic-cli"],
    ["claude-cli:claude-sonnet-5", "anthropic-cli"],
    ["Codevalanche-Local:llama3", "creator-local"],
  ] as const) {
    const engine = buildCodevalancheAgentRunEngineMetadata({ selectedModelId: modelId, source: "manual" })
    assert.equal(engine?.providerId, providerId, modelId)
  }
})

test("permissionSnapshot is initial state and approval events project effective permissions", () => {
  const state = replayCodevalancheAgentRun([
    started,
    {
      v: 1,
      runId: "run_1",
      seq: 2,
      ts: "2026-06-03T10:00:01.000Z",
      kind: "approval.granted",
      payloadV: 1,
      payload: { approvalId: "ap_1", scope: "fs.write", grant: "batch", boundary: "run" },
    },
  ])

  assert.deepEqual(state.permissionSnapshot, [{ scope: "fs.read", grant: "auto", boundary: "run" }])
  assert.ok(state.effectivePermissions.some((permission) => permission.scope === "fs.write" && permission.grant === "batch"))
})

test("capability permission assertion is pure and builds verified markers only after grant", () => {
  const withoutWrite = replayCodevalancheAgentRun([started])
  const withWrite = replayCodevalancheAgentRun([
    started,
    {
      v: 1,
      runId: "run_1",
      seq: 2,
      ts: "2026-06-03T10:00:01.000Z",
      kind: "approval.batched",
      payloadV: 1,
      payload: { approvalId: "ap_1", scope: "fs.write", grant: "batch", boundary: "run" },
    },
  ])

  assert.deepEqual(assertCodevalancheAgentCapabilityPermitted(withoutWrite, CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id), {
    permitted: false,
    requiredScopes: ["fs.write"],
    missingScopes: ["fs.write"],
  })
  assert.equal(buildCodevalancheAgentVerifiedPermissionMarker(withoutWrite, CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id), null)
  const marker = buildCodevalancheAgentVerifiedPermissionMarker(withWrite, CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id)

  assert.deepEqual(assertCodevalancheAgentCapabilityPermitted(withWrite, CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id), {
    permitted: true,
    requiredScopes: ["fs.write"],
    missingScopes: [],
  })
  assert.deepEqual(marker, {
    verified: true,
    capabilityId: CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id,
    scopes: ["fs.write"],
  })
  assert.equal(requiresCodevalancheAgentVerifiedPermissionMarker(CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id), true)
  assert.equal(hasCodevalancheAgentVerifiedPermissionMarker({
    providerId: "local-fs",
    capabilityId: CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id,
    input: {},
    verifiedPermission: marker || undefined,
  }, CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id), true)
})

test("terminal approval riskKey is deterministic metadata and does not imply enforcement", () => {
  const workspaceRoot = "C:/Repo"
  const command = "NPM   install left-pad"
  const first = buildCodevalancheAgentTerminalExecRiskKey({
    command,
    cwd: "C:/Repo",
    shell: "powershell",
    workspaceRoot,
  })
  const second = buildCodevalancheAgentTerminalExecRiskKey({
    command,
    cwd: "C:\\Repo\\",
    shell: "powershell",
    workspaceRoot: "C:\\Repo",
  })
  const subdir = buildCodevalancheAgentTerminalExecRiskKey({
    command,
    cwd: "C:/Repo/packages/app",
    shell: "powershell",
    workspaceRoot,
  })
  const differentCommand = buildCodevalancheAgentTerminalExecRiskKey({
    command: "npm install right-pad",
    cwd: "C:/Repo",
    shell: "powershell",
    workspaceRoot,
  })

  assert.equal(first, second)
  assert.match(first, /^terminal:local:powershell:\.:npm:[a-f0-9]{16}$/)
  assert.match(subdir, /^terminal:local:powershell:packages\/app:npm:[a-f0-9]{16}$/)
  assert.notEqual(first, subdir)
  assert.notEqual(first, differentCommand)

  const state = replayCodevalancheAgentRun([
    {
      ...started,
      payload: {
        actor: { id: "local-user", kind: "local_user" },
        workspace: { id: "workspace_1", rootRef: "local:C:/Repo" },
        permissionSnapshot: [],
      },
    },
    {
      v: 1,
      runId: "run_1",
      seq: 2,
      ts: "2026-06-03T10:00:01.000Z",
      kind: "tool.requested",
      payloadV: 1,
      payload: {
        toolCallId: "tool_terminal",
        capabilityId: CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id,
        providerId: "local-terminal",
        input: { command, cwd: "C:/Repo", shell: "powershell" },
        cancelPolicy: "non_cancelable_after_start",
      },
    },
  ])
  const actions = decideCodevalancheAgentNextActions(state)

  assert.equal(actions.length, 1)
  assert.deepEqual(actions[0], {
    type: "request_approval",
    scope: "terminal.exec",
    toolCallId: "tool_terminal",
    capabilityId: CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id,
    providerId: "local-terminal",
    grant: "ask",
    boundary: "run",
    reason: "terminal.exec requires terminal.exec",
    riskKey: first,
  })
})

test("run.cancel.requested is separate from run.cancelled", () => {
  const requested = replayCodevalancheAgentRun([
    started,
    {
      v: 1,
      runId: "run_1",
      seq: 2,
      ts: "2026-06-03T10:00:01.000Z",
      kind: "run.cancel.requested",
      payloadV: 1,
      payload: { reason: "user" },
    },
  ])

  assert.equal(requested.status, "cancel_requested")
  assert.equal(requested.cancelRequested, true)

  const cancelled = replayCodevalancheAgentRun([
    started,
    {
      v: 1,
      runId: "run_1",
      seq: 2,
      ts: "2026-06-03T10:00:01.000Z",
      kind: "run.cancel.requested",
      payloadV: 1,
      payload: { reason: "user" },
    },
    {
      v: 1,
      runId: "run_1",
      seq: 3,
      ts: "2026-06-03T10:00:02.000Z",
      kind: "run.cancelled",
      payloadV: 1,
      payload: { reason: "safe_boundary_reached" },
    },
  ])

  assert.equal(cancelled.status, "cancelled")
  assert.equal(cancelled.cancelRequested, false)
})

test("external diff decision events replay as auditable projection state", () => {
  const state = replayCodevalancheAgentRun([
    started,
    {
      v: 1,
      runId: "run_1",
      seq: 2,
      ts: "2026-06-03T10:00:01.000Z",
      kind: "external_diff.decision_requested",
      payloadV: 1,
      payload: {
        approvalId: "external_diff_tool_1",
        toolCallId: "tool_1",
        artifactId: "diff_1",
        decision: "approve",
        worktreePath: "C:/repo/.codex-run/external-agent/run_1",
        changedPaths: ["app/page.tsx"],
        diffSha256: "0".repeat(64),
        requestId: "req_1",
      },
    },
    {
      v: 1,
      runId: "run_1",
      seq: 3,
      ts: "2026-06-03T10:00:02.000Z",
      kind: "external_diff.decided",
      payloadV: 1,
      payload: {
        approvalId: "external_diff_tool_1",
        toolCallId: "tool_1",
        artifactId: "diff_1",
        decision: "approve",
        result: "applied",
        applied: true,
        disposedSandbox: true,
        worktreePath: "C:/repo/.codex-run/external-agent/run_1",
        changedPaths: ["app/page.tsx"],
        diffSha256: "0".repeat(64),
        requestId: "req_1",
      },
    },
  ])

  assert.equal(state.externalDiffDecisions.length, 1)
  assert.equal(state.externalDiffDecisions[0].status, "decided")
  assert.equal(state.externalDiffDecisions[0].result, "applied")
  assert.equal(state.externalDiffDecisions[0].applied, true)
  assert.equal(state.externalDiffDecisions[0].disposedSandbox, true)
})

test("fs.read_file capability declares read scope and boundary cancel policy", () => {
  assert.equal(CODEVALANCHE_AGENT_FS_READ_FILE_CAPABILITY.id, "fs.read_file")
  assert.deepEqual(CODEVALANCHE_AGENT_FS_READ_FILE_CAPABILITY.requires, ["fs.read"])
  assert.equal(CODEVALANCHE_AGENT_FS_READ_FILE_CAPABILITY.cancelPolicy, "boundary_only")
})

test("read-only discovery capabilities declare low risk and auto-readable scopes", () => {
  assert.equal(CODEVALANCHE_AGENT_FS_LIST_DIR_CAPABILITY.id, "fs.list_dir")
  assert.equal(CODEVALANCHE_AGENT_FS_LIST_DIR_CAPABILITY.risk, "low")
  assert.deepEqual(CODEVALANCHE_AGENT_FS_LIST_DIR_CAPABILITY.requires, ["fs.read"])
  assert.equal(CODEVALANCHE_AGENT_GIT_STATUS_CAPABILITY.id, "git.status")
  assert.equal(CODEVALANCHE_AGENT_GIT_STATUS_CAPABILITY.cancelPolicy, "boundary_only")
  assert.deepEqual(CODEVALANCHE_AGENT_GIT_STATUS_CAPABILITY.requires, ["git.read"])
  assert.equal(CODEVALANCHE_AGENT_GIT_DIFF_CAPABILITY.id, "git.diff")
  assert.deepEqual(CODEVALANCHE_AGENT_GIT_DIFF_CAPABILITY.requires, ["git.read"])
})

test("same fs.read_file request works for local and remote providers", () => {
  const input = { relativePath: "app/page.tsx" }
  const local = buildCodevalancheAgentFsReadFileProviderRequest("local-fs", input)
  const remote = buildCodevalancheAgentFsReadFileProviderRequest("remote-fs", input)

  assert.equal(local.capabilityId, "fs.read_file")
  assert.equal(remote.capabilityId, "fs.read_file")
  assert.deepEqual(local.input, remote.input)
  assert.notEqual(local.providerId, remote.providerId)
})

test("same fs.list_dir and git requests work for local and remote providers", () => {
  const listLocal = buildCodevalancheAgentFsListDirProviderRequest("local-fs-list", { relativePath: ".", maxEntries: 10 })
  const listRemote = buildCodevalancheAgentFsListDirProviderRequest("remote-fs-list", { relativePath: ".", maxEntries: 10 })
  const statusLocal = buildCodevalancheAgentGitStatusProviderRequest("local-git-status")
  const statusRemote = buildCodevalancheAgentGitStatusProviderRequest("remote-git-status")
  const diffLocal = buildCodevalancheAgentGitDiffProviderRequest("local-git-diff", { relativePath: "app/page.tsx", staged: true })
  const diffRemote = buildCodevalancheAgentGitDiffProviderRequest("remote-git-diff", { relativePath: "app/page.tsx", staged: true })

  assert.equal(listLocal.capabilityId, "fs.list_dir")
  assert.deepEqual(listLocal.input, listRemote.input)
  assert.equal(statusLocal.capabilityId, "git.status")
  assert.deepEqual(statusLocal.input, statusRemote.input)
  assert.equal(diffLocal.capabilityId, "git.diff")
  assert.deepEqual(diffLocal.input, diffRemote.input)
})

test("decide proposes provider call only from reduced state and never allocates ids", () => {
  const state = replayCodevalancheAgentRun([
    started,
    {
      v: 1,
      runId: "run_1",
      seq: 2,
      ts: "2026-06-03T10:00:01.000Z",
      kind: "tool.requested",
      payloadV: 1,
      payload: {
        toolCallId: "tool_1",
        capabilityId: "fs.read_file",
        providerId: "local-fs",
        input: { relativePath: "app/page.tsx", encoding: "utf8" },
        cancelPolicy: "boundary_only",
      },
    },
  ])

  const actions = decideCodevalancheAgentNextActions(state)
  assert.deepEqual(actions, [{
    type: "call_provider",
    capabilityId: "fs.read_file",
    providerId: "local-fs",
    toolCallId: "tool_1",
    input: { relativePath: "app/page.tsx", encoding: "utf8" },
  }])
})

test("decide requests git.read approval once before git provider call", () => {
  const state = replayCodevalancheAgentRun([
    {
      ...started,
      payload: {
        ...(started.payload as Record<string, unknown>),
        permissionSnapshot: [],
      },
    },
    {
      v: 1,
      runId: "run_1",
      seq: 2,
      ts: "2026-06-03T10:00:01.000Z",
      kind: "tool.requested",
      payloadV: 1,
      payload: {
        toolCallId: "tool_git",
        capabilityId: "git.status",
        providerId: "local-git-status",
        input: { porcelain: true },
        cancelPolicy: "boundary_only",
      },
    },
  ])

  const actions = decideCodevalancheAgentNextActions(state)
  assert.deepEqual(actions, [{
    type: "request_approval",
    scope: "git.read",
    toolCallId: "tool_git",
    capabilityId: "git.status",
    providerId: "local-git-status",
    grant: "auto",
    boundary: "run",
    reason: "git.status requires git.read",
  }])
})

test("provider result is converted by run owner boundary into resolved event", () => {
  const request = buildCodevalancheAgentFsReadFileProviderRequest("local-fs", { relativePath: "app/page.tsx" })
  const event = buildCodevalancheAgentToolResolvedEventFromProviderResult({
    baseEvent: {
      v: 1,
      runId: "run_1",
      seq: 3,
      ts: "2026-06-03T10:00:02.000Z",
    },
    toolCallId: "tool_1",
    request,
    result: { ok: true, output: { relativePath: "app/page.tsx", content: "ok", encoding: "utf8" } },
  })

  assert.equal(event.kind, "tool.resolved")
  assert.equal(event.seq, 3)
})

test("provider failed result preserves diagnostic output in failed event", () => {
  const request = {
    providerId: "local-terminal",
    capabilityId: CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id,
    input: { command: "python -m pytest" },
  }
  const event = buildCodevalancheAgentToolResolvedEventFromProviderResult({
    baseEvent: {
      v: 1,
      runId: "run_1",
      seq: 3,
      ts: "2026-06-03T10:00:02.000Z",
    },
    toolCallId: "tool_terminal",
    request,
    result: {
      ok: false,
      output: {
        command: "python -m pytest",
        exitCode: 1,
        stdout: "FAILED test_calc.py::test_add\n",
        stderr: "",
      },
      error: { code: "terminal_exit_nonzero", message: "Command exited with 1." },
    },
  })
  const payload = event.payload as { output?: { exitCode?: number; stdout?: string } }

  assert.equal(event.kind, "tool.failed")
  assert.equal(payload.output?.exitCode, 1)
  assert.match(payload.output?.stdout || "", /FAILED test_calc/)
})

test("replay folds events without calling providers", () => {
  let providerCalls = 0
  const events: CodevalancheAgentEvent[] = [
    started,
    {
      v: 1,
      runId: "run_1",
      seq: 2,
      ts: "2026-06-03T10:00:01.000Z",
      kind: "tool.requested",
      payloadV: 1,
      payload: {
        toolCallId: "tool_1",
        capabilityId: "fs.read_file",
        providerId: "local-fs",
        input: { relativePath: "app/page.tsx", encoding: "utf8" },
        cancelPolicy: "boundary_only",
      },
    },
    {
      v: 1,
      runId: "run_1",
      seq: 3,
      ts: "2026-06-03T10:00:02.000Z",
      kind: "tool.resolved",
      payloadV: 1,
      payload: {
        toolCallId: "tool_1",
        capabilityId: "fs.read_file",
        providerId: "local-fs",
        output: { relativePath: "app/page.tsx", content: "ok", encoding: "utf8" },
      },
    },
  ]

  const state = replayCodevalancheAgentRun(events)
  assert.equal(providerCalls, 0)
  assert.equal(state.toolCalls[0]?.status, "resolved")
  assert.equal((state.toolCalls[0]?.output as { content: string }).content, "ok")
})

test("tool stdout and stderr replay stay bounded and tail preserving", () => {
  const request = agentEvent(2, "tool.requested", {
    toolCallId: "tool_terminal",
    capabilityId: "terminal.exec",
    providerId: "local-terminal",
    input: { command: "node noisy.js" },
    cancelPolicy: "non_cancelable_after_start",
  })
  const manyStdoutEvents = Array.from({ length: CODEVALANCHE_AGENT_TOOL_OUTPUT_MAX_CHUNKS + 8 }, (_, index) =>
    agentEvent(3 + index, "tool.stdout", {
      toolCallId: "tool_terminal",
      capabilityId: "terminal.exec",
      providerId: "local-terminal",
      chunk: `line-${index}\n`,
    }),
  )
  const largeStderrEvent = agentEvent(3 + manyStdoutEvents.length, "tool.stderr", {
    toolCallId: "tool_terminal",
    capabilityId: "terminal.exec",
    providerId: "local-terminal",
    chunk: `${"x".repeat(CODEVALANCHE_AGENT_TOOL_OUTPUT_MAX_CHARS + 128)}stderr-tail`,
  })

  const state = replayCodevalancheAgentRun([
    started,
    request,
    ...manyStdoutEvents,
    largeStderrEvent,
  ])
  const stdout = state.toolCalls[0]?.stdout || []
  const stderr = state.toolCalls[0]?.stderr || []

  assert.ok(stdout.length <= CODEVALANCHE_AGENT_TOOL_OUTPUT_MAX_CHUNKS)
  assert.match(stdout[0] || "", /truncated/)
  assert.equal(stdout.at(-1), `line-${CODEVALANCHE_AGENT_TOOL_OUTPUT_MAX_CHUNKS + 7}\n`)
  assert.equal(stderr.length, 1)
  assert.ok((stderr[0] || "").length <= CODEVALANCHE_AGENT_TOOL_OUTPUT_MAX_CHARS)
  assert.match(stderr[0] || "", /truncated/)
  assert.ok((stderr[0] || "").endsWith("stderr-tail"))
})

test("upcaster converts old tool.resolved payload before reduction", () => {
  const oldEvent: CodevalancheAgentEvent = {
    v: 1,
    runId: "run_1",
    seq: 2,
    ts: "2026-06-03T10:00:01.000Z",
    kind: "tool.resolved",
    payloadV: 0,
    payload: {
      toolCallId: "tool_1",
      capabilityId: "fs.read_file",
      providerId: "local-fs",
      result: { content: "old" },
    },
  }

  const upcasted = upcastCodevalancheAgentEvent(oldEvent)
  assert.equal(upcasted.payloadV, 1)
  assert.deepEqual((upcasted.payload as { output: unknown }).output, { content: "old" })
})

test("validateCodevalancheAgentEventLog requires one run and contiguous seq", () => {
  const valid = validateCodevalancheAgentEventLog([started])
  assert.equal(valid.ok, true)

  const invalid = validateCodevalancheAgentEventLog([
    started,
    { ...started, runId: "run_2", seq: 3 },
  ])
  assert.equal(invalid.ok, false)
  assert.ok(invalid.errors.includes("mixed_run_ids"))
  assert.ok(invalid.errors.includes("non_contiguous_seq:3"))
})

test("validateCodevalancheAgentEventLog rejects duplicate starts, post-terminal events, and invalid cancel transitions", () => {
  const duplicateStart = validateCodevalancheAgentEventLog([
    started,
    { ...started, seq: 2, ts: "2026-06-03T10:00:02.000Z" },
  ])
  assert.equal(duplicateStart.ok, false)
  assert.ok(duplicateStart.errors.includes("duplicate_run_started:2"))

  const afterFinished = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "run.finished", { reason: "done" }),
    agentEvent(3, "budget.updated", { budgetId: "tokens", metric: "tokens", current: 1, limit: 10, severity: "info" }),
  ])
  assert.equal(afterFinished.ok, false)
  assert.ok(afterFinished.errors.includes("event_after_terminal:run.finished:budget.updated:3"))

  const afterFailed = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "run.failed", { reason: "provider_failed" }),
    agentEvent(3, "budget.updated", { budgetId: "tokens", metric: "tokens", current: 1, limit: 10, severity: "info" }),
  ])
  assert.equal(afterFailed.ok, false)
  assert.ok(afterFailed.errors.includes("event_after_terminal:run.failed:budget.updated:3"))

  const afterCancelled = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "run.cancel.requested", { reason: "user" }),
    agentEvent(3, "run.cancelled", { reason: "safe_boundary_reached" }),
    agentEvent(4, "budget.updated", { budgetId: "tokens", metric: "tokens", current: 1, limit: 10, severity: "info" }),
  ])
  assert.equal(afterCancelled.ok, false)
  assert.ok(afterCancelled.errors.includes("event_after_terminal:run.cancelled:budget.updated:4"))

  const secondTerminal = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "run.finished", { reason: "done" }),
    agentEvent(3, "run.failed", { reason: "late_failure" }),
  ])
  assert.equal(secondTerminal.ok, false)
  assert.ok(secondTerminal.errors.includes("event_after_terminal:run.finished:run.failed:3"))
  assert.ok(secondTerminal.errors.includes("second_terminal:run.finished:run.failed:3"))

  const duplicateCancel = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "run.cancel.requested", { reason: "user" }),
    agentEvent(3, "run.cancel.requested", { reason: "user_again" }),
  ])
  assert.equal(duplicateCancel.ok, false)
  assert.ok(duplicateCancel.errors.includes("duplicate_cancel_request:3"))

  const cancelledWithoutRequest = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "run.cancelled", { reason: "unsafe_transition" }),
  ])
  assert.equal(cancelledWithoutRequest.ok, false)
  assert.ok(cancelledWithoutRequest.errors.includes("cancelled_without_request:2"))

  const finishedAfterCancel = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "run.cancel.requested", { reason: "user" }),
    agentEvent(3, "run.finished", { reason: "done" }),
  ])
  assert.equal(finishedAfterCancel.ok, false)
  assert.ok(finishedAfterCancel.errors.includes("finished_after_cancel_request:3"))

  assert.equal(validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "run.cancel.requested", { reason: "user" }),
    agentEvent(3, "run.cancelled", { reason: "safe_boundary_reached" }),
  ]).ok, true)
  assert.equal(validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "run.cancel.requested", { reason: "user" }),
    agentEvent(3, "run.failed", { reason: "provider_failed" }),
  ]).ok, true)
})

test("validateCodevalancheAgentEventLog maps the complete live tool lifecycle", () => {
  const validation = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "tool.requested", { toolCallId: "tool_1" }),
    agentEvent(3, "tool.started", { toolCallId: "tool_1" }),
    agentEvent(4, "tool.stdout", { toolCallId: "tool_1" }),
    agentEvent(5, "tool.stderr", { toolCallId: "tool_1" }),
    agentEvent(6, "tool.exited", { toolCallId: "tool_1" }),
    agentEvent(7, "tool.resolved", { toolCallId: "tool_1" }),
    agentEvent(8, "run.finished", { reason: "done" }),
  ])

  assert.deepEqual(validation, { ok: true, errors: [] })
})

test("every run terminal requires each accepted tool request to have one terminal", () => {
  const terminalCases: ReadonlyArray<Readonly<{
    label: string
    tail: readonly CodevalancheAgentEvent[]
    expectedSequence: number
  }>> = [
    {
      label: "finished",
      tail: [agentEvent(3, "run.finished", { reason: "done" })],
      expectedSequence: 2,
    },
    {
      label: "failed",
      tail: [agentEvent(3, "run.failed", { reason: "provider_failed" })],
      expectedSequence: 2,
    },
    {
      label: "cancelled",
      tail: [
        agentEvent(3, "run.cancel.requested", { reason: "user" }),
        agentEvent(4, "run.cancelled", { reason: "safe_boundary_reached" }),
      ],
      expectedSequence: 2,
    },
  ]

  for (const terminalCase of terminalCases) {
    const validation = validateCodevalancheAgentEventLog([
      started,
      agentEvent(2, "tool.requested", { toolCallId: `tool_${terminalCase.label}` }),
      ...terminalCase.tail,
    ])

    assert.ok(
      validation.errors.includes(
        `missing_terminal:tool_${terminalCase.label}:${terminalCase.expectedSequence}`,
      ),
      `${terminalCase.label}: ${validation.errors.join(",")}`,
    )
  }
})

test("validateCodevalancheAgentEventLog fails closed on invalid operation ids for every live tool kind", () => {
  const toolKinds = [
    "tool.requested",
    "tool.started",
    "tool.stdout",
    "tool.stderr",
    "tool.exited",
    "tool.resolved",
    "tool.failed",
  ] as const
  const invalidPayloads: Array<{ label: string; payload: unknown }> = [
    { label: "missing", payload: {} },
    { label: "null", payload: { toolCallId: null } },
    { label: "number", payload: { toolCallId: 7 } },
    { label: "empty", payload: { toolCallId: "" } },
    { label: "whitespace", payload: { toolCallId: "   " } },
  ]

  for (const kind of toolKinds) {
    for (const { label, payload } of invalidPayloads) {
      const validation = validateCodevalancheAgentEventLog([
        started,
        agentEvent(2, kind, payload),
        agentEvent(3, "run.finished", { reason: "done" }),
      ])

      assert.deepEqual(
        validation.errors,
        [`invalid_tool_operation_id:${kind}:2`],
        `${kind}:${label}`,
      )
    }
  }
})

test("validateCodevalancheAgentEventLog keeps new lifecycle diagnostics in source order", () => {
  const validation = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "tool.started", { toolCallId: "orphan_progress" }),
    agentEvent(3, "tool.stdout", { toolCallId: "" }),
    agentEvent(4, "tool.resolved", { toolCallId: "orphan_terminal" }),
    agentEvent(5, "tool.requested", { toolCallId: 7 }),
    agentEvent(6, "tool.requested", { toolCallId: "tool_open" }),
    agentEvent(7, "run.finished", { reason: "done" }),
  ])

  assert.deepEqual(validation.errors, [
    "progress_without_request:orphan_progress:2",
    "invalid_tool_operation_id:tool.stdout:3",
    "terminal_without_request:orphan_terminal:4",
    "invalid_tool_operation_id:tool.requested:5",
    "missing_terminal:tool_open:6",
  ])
})

test("validateCodevalancheAgentEventLog rejects every orphan live tool progress kind", () => {
  const progressKinds = ["tool.started", "tool.stdout", "tool.stderr", "tool.exited"] as const

  for (const kind of progressKinds) {
    const validation = validateCodevalancheAgentEventLog([
      started,
      agentEvent(2, kind, { toolCallId: `orphan_${kind}` }),
    ])

    assert.ok(validation.errors.includes(`progress_without_request:orphan_${kind}:2`), kind)
  }
})

test("validateCodevalancheAgentEventLog rejects orphan and repeated live tool terminals", () => {
  for (const kind of ["tool.resolved", "tool.failed"] as const) {
    const validation = validateCodevalancheAgentEventLog([
      started,
      agentEvent(2, kind, { toolCallId: `orphan_${kind}` }),
    ])

    assert.ok(validation.errors.includes(`terminal_without_request:orphan_${kind}:2`), kind)
  }

  const resolvedThenFailed = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "tool.resolved", { toolCallId: "tool_1" }),
    agentEvent(3, "tool.failed", { toolCallId: "tool_1" }),
  ])
  assert.ok(resolvedThenFailed.errors.includes("terminal_without_request:tool_1:2"))
  assert.ok(resolvedThenFailed.errors.includes("second_terminal:tool_1:3"))
})

test("validateCodevalancheAgentEventLog rejects duplicate, late, and second-terminal tool transitions", () => {
  const duplicateRequest = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "tool.requested", { toolCallId: "tool_1" }),
    agentEvent(3, "tool.requested", { toolCallId: "tool_1" }),
  ])
  assert.ok(duplicateRequest.errors.includes("duplicate_request:tool_1:3"))

  const requestAfterTerminal = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "tool.requested", { toolCallId: "tool_1" }),
    agentEvent(3, "tool.resolved", { toolCallId: "tool_1" }),
    agentEvent(4, "tool.requested", { toolCallId: "tool_1" }),
  ])
  assert.ok(requestAfterTerminal.errors.includes("request_after_terminal:tool_1:4"))

  const progressAfterTerminal = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "tool.requested", { toolCallId: "tool_1" }),
    agentEvent(3, "tool.resolved", { toolCallId: "tool_1" }),
    agentEvent(4, "tool.started", { toolCallId: "tool_1" }),
  ])
  assert.ok(progressAfterTerminal.errors.includes("progress_after_terminal:tool_1:4"))

  const secondTerminal = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "tool.requested", { toolCallId: "tool_1" }),
    agentEvent(3, "tool.resolved", { toolCallId: "tool_1" }),
    agentEvent(4, "tool.failed", { toolCallId: "tool_1" }),
  ])
  assert.ok(secondTerminal.errors.includes("second_terminal:tool_1:4"))
})

test("validateCodevalancheAgentEventLog permits an open tool only while the run remains nonterminal", () => {
  const openRequest = agentEvent(2, "tool.requested", { toolCallId: "tool_open" })

  assert.equal(validateCodevalancheAgentEventLog([started, openRequest]).ok, true)
  assert.equal(validateCodevalancheAgentEventLog([
    started,
    openRequest,
    agentEvent(3, "run.cancel.requested", { reason: "user" }),
  ]).ok, true)
})

test("validateCodevalancheAgentEventLog appends lifecycle findings after existing diagnostics", () => {
  const validation = validateCodevalancheAgentEventLog([
    started,
    { ...started, seq: 2, ts: "2026-06-03T10:00:02.000Z" },
    agentEvent(3, "tool.resolved", { toolCallId: "tool_orphan" }),
  ])

  assert.deepEqual(validation.errors, [
    "duplicate_run_started:2",
    "terminal_without_request:tool_orphan:3",
  ])
})

test("validateCodevalancheAgentEventLog requires approval decisions to reference matching approval requests", () => {
  const valid = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "tool.requested", {
      toolCallId: "tool_1",
      capabilityId: "fs.write_file",
      providerId: "local-fs",
      input: { relativePath: "app/page.tsx", content: "new" },
      cancelPolicy: "reversible",
    }),
    agentEvent(3, "approval.requested", {
      approvalId: "approval_1",
      scope: "fs.write",
      grant: "ask",
      boundary: "run",
      toolCallId: "tool_1",
      capabilityId: "fs.write_file",
      providerId: "local-fs",
    }),
    agentEvent(4, "approval.granted", {
      approvalId: "approval_1",
      scope: "fs.write",
      grant: "auto",
      boundary: "run",
      toolCallId: "tool_1",
      capabilityId: "fs.write_file",
      providerId: "local-fs",
    }),
  ])
  assert.equal(valid.ok, true)

  const forged = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "approval.granted", {
      approvalId: "approval_1",
      scope: "fs.write",
      grant: "auto",
      boundary: "run",
      toolCallId: "tool_1",
      capabilityId: "fs.write_file",
      providerId: "local-fs",
    }),
  ])
  assert.equal(forged.ok, false)
  assert.ok(forged.errors.includes("approval_without_request:approval.granted:approval_1"))

  const mismatched = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "approval.requested", {
      approvalId: "approval_1",
      scope: "fs.write",
      grant: "ask",
      boundary: "run",
      toolCallId: "tool_1",
      capabilityId: "fs.write_file",
      providerId: "local-fs",
    }),
    agentEvent(3, "approval.batched", {
      approvalId: "approval_1",
      scope: "fs.write",
      grant: "batch",
      boundary: "run",
      toolCallId: "tool_2",
      capabilityId: "fs.write_file",
      providerId: "local-fs",
    }),
  ])
  assert.equal(mismatched.ok, false)
  assert.ok(mismatched.errors.includes("approval_request_mismatch:approval.batched:approval_1"))

  const rejected = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "approval.rejected", {
      approvalId: "approval_1",
      scope: "fs.write",
      grant: "deny",
      boundary: "run",
      toolCallId: "tool_1",
      capabilityId: "fs.write_file",
      providerId: "local-fs",
    }),
  ])
  assert.equal(rejected.ok, false)
  assert.ok(rejected.errors.includes("approval_without_request:approval.rejected:approval_1"))
})

test("validateCodevalancheAgentEventLog requires evidence to reference a matching tool request", () => {
  const valid = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "tool.requested", {
      toolCallId: "tool_1",
      capabilityId: "fs.read_file",
      providerId: "local-fs",
      input: { relativePath: "app/page.tsx" },
      cancelPolicy: "boundary_only",
    }),
    agentEvent(3, "evidence.added", {
      toolCallId: "tool_1",
      capabilityId: "fs.read_file",
      providerId: "local-fs",
      kind: "summary",
      content: "Read app/page.tsx",
    }),
  ])
  assert.equal(valid.ok, true)

  const forged = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "evidence.added", {
      toolCallId: "tool_1",
      capabilityId: "fs.read_file",
      providerId: "local-fs",
      kind: "summary",
      content: "No request.",
    }),
  ])
  assert.equal(forged.ok, false)
  assert.ok(forged.errors.includes("evidence_without_tool_request:tool_1"))

  const mismatched = validateCodevalancheAgentEventLog([
    started,
    agentEvent(2, "tool.requested", {
      toolCallId: "tool_1",
      capabilityId: "fs.read_file",
      providerId: "local-fs",
      input: { relativePath: "app/page.tsx" },
      cancelPolicy: "boundary_only",
    }),
    agentEvent(3, "evidence.added", {
      toolCallId: "tool_1",
      capabilityId: "fs.write_file",
      providerId: "local-fs",
      kind: "summary",
      content: "Wrong capability.",
    }),
  ])
  assert.equal(mismatched.ok, false)
  assert.ok(mismatched.errors.includes("evidence_tool_request_mismatch:tool_1"))
})

function agentEvent(
  seq: number,
  kind: CodevalancheAgentEvent["kind"],
  payload: unknown,
): CodevalancheAgentEvent {
  return {
    v: 1,
    runId: "run_1",
    seq,
    ts: `2026-06-03T10:00:${String(seq).padStart(2, "0")}.000Z`,
    kind,
    payloadV: 1,
    payload,
  }
}
