import assert from "node:assert/strict"
import test from "node:test"

import { CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY } from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import { createCodevalancheAgentRunOwner, createInMemoryCodevalancheAgentEventStore } from "../lib/agent/codevalancheAgentRunOwner.ts"
import {
  buildCodevalancheToolGrantKey,
  resolveCodevalancheToolPolicyDecision,
  type CodevalancheToolPolicyGrant,
  type CodevalancheToolPolicyResolverInput,
} from "../lib/agent/codevalancheAgentToolPolicyResolver.ts"
import {
  buildCodevalancheStudioPreviewStartApproval,
  resolveCodevalancheStudioPreviewStartApproval,
} from "../lib/codevalanche/studio/codevalancheStudioTechnicalApprovals.ts"

const BASE_CONTEXT = {
  actor: { id: "local-user", kind: "local_user" } as const,
  session: { id: "session-1", accountId: "account-1", signedIn: true } as const,
  workspace: { id: "workspace-a", rootRef: "local:C:/repo" } as const,
  conversation: { id: "conversation-1" } as const,
  run: { id: "run-1" } as const,
} satisfies Pick<CodevalancheToolPolicyResolverInput, "actor" | "session" | "workspace" | "conversation" | "run">

function createPolicyBoundaryTestOwner() {
  let id = 0
  return createCodevalancheAgentRunOwner({
    store: createInMemoryCodevalancheAgentEventStore(),
    providers: {},
    now: () => "2026-06-16T00:00:00.000Z",
    newId: (prefix) => `${prefix}_${++id}`,
  })
}

test("resolver allows fs.write in edit mode and emits a workspace ToolGrantKey", () => {
  const decision = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "fs.write",
    riskKey: "app/page.tsx",
    permissionMode: "edit",
    environment: { available: true },
  })

  assert.equal(decision.status, "allowed")
  assert.equal(decision.boundary, "workspace")
  assert.equal(decision.toolGrantKey.toolId, "fs.write")
  assert.equal(decision.toolGrantKey.riskKey, "app/page.tsx")
  assert.equal(decision.toolGrantKey.actorId, "local-user")
  assert.match(decision.toolGrantKey.workspaceHash, /^w_[a-f0-9]{8}$/)
  assert.equal(decision.redactionPolicy.level, "sensitive")
  assert.equal(decision.evidence.event, "tool.policy.decision")
  assert.equal(decision.evidence.workspaceId, "workspace-a")
  assert.equal(decision.evidence.runId, "run-1")
})

test("resolver requires terminal.exec approval until a one-time grant matches", () => {
  const pending = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "terminal.exec",
    riskKey: "pwsh:npm test",
    permissionMode: "ask",
    environment: { available: true },
  })

  assert.equal(pending.status, "requiresApproval")
  assert.equal(pending.boundary, "run")
  assert.equal(pending.redactionPolicy.level, "secret")

  const grant: CodevalancheToolPolicyGrant = {
    key: pending.toolGrantKey,
    decision: "allow",
    source: "one_time",
  }
  const allowed = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "terminal.exec",
    riskKey: "pwsh:npm test",
    permissionMode: "ask",
    oneTimeGrants: [grant],
    environment: { available: true },
  })

  assert.equal(allowed.status, "allowed")
  assert.equal(allowed.reasonCode, "one_time_grant_allowed")
  assert.deepEqual(allowed.evidence.matchedGrant, {
    source: "one_time",
    decision: "allow",
    boundary: "run",
  })
})

test("resolver approval tuning tightens terminal and browser grants without blocking local model generate", () => {
  const approvalTuning = { requireExplicitGrantForAllowedModes: true }
  const terminalDefault = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "terminal.exec",
    riskKey: "pwsh:npm test",
    permissionMode: "full",
    environment: { available: true },
  })
  const terminalTuned = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "terminal.exec",
    riskKey: "pwsh:npm test",
    permissionMode: "full",
    approvalTuning,
    environment: { available: true },
  })
  const terminalAllowed = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "terminal.exec",
    riskKey: "pwsh:npm test",
    permissionMode: "full",
    approvalTuning,
    oneTimeGrants: [{
      key: terminalTuned.toolGrantKey,
      decision: "allow",
      source: "one_time",
    }],
    environment: { available: true },
  })
  const screenshotDefault = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "browser.screenshot",
    riskKey: "preview:http://127.0.0.1:5173",
    permissionMode: "edit",
    environment: { available: true },
  })
  const screenshotTuned = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "browser.screenshot",
    riskKey: "preview:http://127.0.0.1:5173",
    permissionMode: "edit",
    approvalTuning,
    environment: { available: true },
  })
  const remoteTuned = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "remote.execute",
    riskKey: "remote-execute",
    permissionMode: "full",
    approvalTuning,
    environment: { available: true },
  })
  const localModelGenerate = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "local-model.invoke",
    riskKey: "creator-local:qwen2.5:http://127.0.0.1:11434",
    permissionMode: "plan",
    approvalTuning,
    environment: { available: true },
  })

  assert.equal(terminalDefault.status, "allowed")
  assert.equal(terminalTuned.status, "requiresApproval")
  assert.equal(terminalTuned.reasonCode, "explicit_grant_required")
  assert.equal(terminalAllowed.status, "allowed")
  assert.equal(terminalAllowed.reasonCode, "one_time_grant_allowed")
  assert.equal(screenshotDefault.status, "allowed")
  assert.equal(screenshotTuned.status, "requiresApproval")
  assert.equal(screenshotTuned.reasonCode, "explicit_grant_required")
  assert.equal(remoteTuned.status, "requiresApproval")
  assert.equal(remoteTuned.reasonCode, "explicit_grant_required")
  assert.equal(localModelGenerate.status, "allowed")
  assert.equal(localModelGenerate.reasonCode, "permission_mode_allowed")
})

test("run owner grant and reject approvals inherit requested boundaries", async () => {
  const decide = async (decision: "grant" | "reject") => {
    const owner = createPolicyBoundaryTestOwner()
    owner.startRun({
      actor: BASE_CONTEXT.actor,
      workspace: BASE_CONTEXT.workspace,
      permissionSnapshot: [],
    })
    owner.requestTool({
      capabilityId: CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id,
      providerId: "local-fs-write",
      toolCallId: `tool_fs_write_boundary_${decision}`,
      toolInput: { relativePath: "app/page.tsx", content: "export default null\n" },
    })
    await owner.runNextActions()
    const approvalId = owner.replay().pendingApprovalIds[0]
    assert.ok(approvalId)
    if (decision === "grant") owner.grantApproval({ approvalId, scope: "fs.write", grant: "batch" })
    else owner.rejectApproval({ approvalId, scope: "fs.write" })
    const recorded = owner.events().find((event) =>
      event.kind === (decision === "grant" ? "approval.granted" : "approval.rejected")
    )
    assert.ok(recorded)
    return recorded
  }
  const approvals = [await decide("grant"), await decide("reject")]

  assert.deepEqual(approvals.map((event) => (event.payload as { boundary?: string }).boundary), [
    "workspace",
    "workspace",
  ])
})

test("resolver surfaces needsSecret before remote.execute can run", () => {
  const decision = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "remote.execute",
    riskKey: "codex-cli",
    permissionMode: "full",
    environment: {
      available: true,
      requiresSecret: true,
      secretRef: "codevalanche-secret://codex",
    },
  })

  assert.equal(decision.status, "needsSecret")
  assert.equal(decision.boundary, "provider")
  assert.equal(decision.reasonCode, "missing_secret")
  assert.equal(decision.evidence.environment.requiresSecret, true)
})

test("resolver keeps browser-preview approval-gated in Ask/Edit and starts directly in Full", () => {
  for (const permissionMode of ["ask", "edit", "full"] as const) {
    const pending = resolveCodevalancheToolPolicyDecision({
      ...BASE_CONTEXT,
      toolId: "browser-preview",
      riskKey: "start",
      permissionMode,
      environment: { available: true },
    })
    const grant: CodevalancheToolPolicyGrant = {
      key: pending.toolGrantKey,
      decision: "allow",
      source: "one_time",
    }
    const allowed = resolveCodevalancheToolPolicyDecision({
      ...BASE_CONTEXT,
      toolId: "browser-preview",
      riskKey: "start",
      permissionMode,
      oneTimeGrants: [grant],
      environment: { available: true },
    })

    const startsDirectly = permissionMode === "full"
    assert.equal(pending.status, startsDirectly ? "allowed" : "requiresApproval", permissionMode)
    assert.equal(pending.boundary, "workspace", permissionMode)
    assert.equal(pending.reasonCode, startsDirectly ? "permission_mode_allowed" : "approval_required", permissionMode)
    assert.equal(allowed.status, "allowed", permissionMode)
    assert.equal(allowed.reasonCode, "one_time_grant_allowed", permissionMode)

    const wrongRisk = resolveCodevalancheToolPolicyDecision({
      ...BASE_CONTEXT,
      toolId: "browser-preview",
      riskKey: "start",
      permissionMode,
      oneTimeGrants: [{
        ...grant,
        key: { ...grant.key, riskKey: "start:other" },
      }],
      environment: { available: true },
    })
    const wrongBoundary = resolveCodevalancheToolPolicyDecision({
      ...BASE_CONTEXT,
      toolId: "browser-preview",
      riskKey: "start",
      permissionMode,
      oneTimeGrants: [{
        ...grant,
        key: { ...grant.key, boundary: "run" },
      }],
      environment: { available: true },
    })

    assert.equal(wrongRisk.status, startsDirectly ? "allowed" : "requiresApproval", permissionMode)
    assert.equal(wrongRisk.reasonCode, startsDirectly ? "permission_mode_allowed" : "approval_required", permissionMode)
    assert.equal(wrongBoundary.status, startsDirectly ? "allowed" : "requiresApproval", permissionMode)
    assert.equal(wrongBoundary.reasonCode, startsDirectly ? "permission_mode_allowed" : "approval_required", permissionMode)
  }

  const plan = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "browser-preview",
    riskKey: "start",
    permissionMode: "plan",
    oneTimeGrants: [{
      key: buildCodevalancheToolGrantKey({
        toolId: "browser-preview",
        actor: BASE_CONTEXT.actor,
        workspace: BASE_CONTEXT.workspace,
        boundary: "workspace",
        riskKey: "start",
      }),
      decision: "allow",
      source: "one_time",
    }],
    environment: { available: true },
  })

  assert.equal(plan.status, "blockedByPolicy")
  assert.equal(plan.reasonCode, "permission_mode_blocked")
  assert.equal(plan.boundary, "workspace")
})

test("resolver allows screenshot only when capability and mode permit it", () => {
  const allowed = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "screenshot",
    riskKey: "preview:http://127.0.0.1:5173",
    permissionMode: "edit",
    environment: { available: true },
  })
  const unavailable = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "screenshot",
    riskKey: "preview:http://127.0.0.1:5173",
    permissionMode: "edit",
    environment: { available: false, unavailableReason: "playwright_unavailable" },
  })

  assert.equal(allowed.status, "allowed")
  assert.equal(allowed.redactionPolicy.evidence, "metadata_only")
  assert.equal(unavailable.status, "denied")
  assert.equal(unavailable.reason, "playwright_unavailable")
  assert.equal(unavailable.evidence.environment.available, false)
})

test("resolver keeps external-diff apply approval-gated even in full mode", () => {
  const pending = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "external-diff",
    riskKey: "sha256:abc123",
    permissionMode: "full",
    environment: { available: true },
  })
  const grant: CodevalancheToolPolicyGrant = {
    key: pending.toolGrantKey,
    decision: "allow",
    source: "one_time",
  }
  const allowed = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "external-diff",
    riskKey: "sha256:abc123",
    permissionMode: "full",
    oneTimeGrants: [grant],
    environment: { available: true },
  })

  assert.equal(pending.status, "requiresApproval")
  assert.equal(pending.reasonCode, "approval_required")
  assert.equal(allowed.status, "allowed")
})

test("resolver keeps remote.execute approval-gated in ask, edit, and plan modes", () => {
  for (const permissionMode of ["ask", "edit"] as const) {
    const pending = resolveCodevalancheToolPolicyDecision({
      ...BASE_CONTEXT,
      toolId: "remote.execute",
      riskKey: "remote-execute",
      permissionMode,
      environment: { available: true },
    })
    const grant: CodevalancheToolPolicyGrant = {
      key: pending.toolGrantKey,
      decision: "allow",
      source: "one_time",
    }
    const allowed = resolveCodevalancheToolPolicyDecision({
      ...BASE_CONTEXT,
      toolId: "remote.execute",
      riskKey: "remote-execute",
      permissionMode,
      oneTimeGrants: [grant],
      environment: { available: true },
    })

    assert.equal(pending.status, "requiresApproval", permissionMode)
    assert.equal(pending.boundary, "provider", permissionMode)
    assert.equal(pending.reasonCode, "approval_required", permissionMode)
    assert.equal(allowed.status, "allowed", permissionMode)
    assert.equal(allowed.reasonCode, "one_time_grant_allowed", permissionMode)
  }

  const plan = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "remote.execute",
    riskKey: "remote-execute",
    permissionMode: "plan",
    environment: { available: true },
  })

  assert.equal(plan.status, "requiresApproval")
  assert.equal(plan.reasonCode, "approval_required")
  assert.equal(plan.boundary, "provider")
})

test("future MCP SSH and computer-use tools default to denied unavailable", () => {
  for (const toolId of ["mcp.call", "ssh.exec", "computer-use", "computer-use.action"]) {
    const decision = resolveCodevalancheToolPolicyDecision({
      ...BASE_CONTEXT,
      toolId,
      riskKey: "default",
      permissionMode: "full",
    })

    assert.equal(decision.status, "denied", toolId)
    assert.equal(decision.reasonCode, "environment_unavailable", toolId)
    assert.equal(decision.evidence.environment.available, false, toolId)
  }
})

test("resolver treats local-model.invoke as available model invocation metadata", () => {
  const decision = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "local-model.invoke",
    riskKey: "creator-local:qwen2.5",
    permissionMode: "plan",
    environment: { available: true },
  })

  assert.equal(decision.status, "allowed")
  assert.equal(decision.boundary, "provider")
  assert.equal(decision.toolGrantKey.toolId, "local-model.invoke")
})

test("resolver treats local-ai.manage as approval-gated provider management metadata", () => {
  const pending = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "local-ai.manage",
    riskKey: "pull:qwen2.5",
    permissionMode: "ask",
    environment: { available: true },
  })
  const plan = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "local_ai.manage",
    riskKey: "pull:qwen2.5",
    permissionMode: "plan",
    environment: { available: true },
  })

  assert.equal(pending.status, "requiresApproval")
  assert.equal(pending.boundary, "provider")
  assert.equal(pending.toolGrantKey.toolId, "local-ai.manage")
  assert.equal(plan.status, "blockedByPolicy")
  assert.equal(plan.toolGrantKey.toolId, "local-ai.manage")
})

test("saved grant denial overrides otherwise allowed policy", () => {
  const deniedKey = buildCodevalancheToolGrantKey({
    actor: BASE_CONTEXT.actor,
    workspace: BASE_CONTEXT.workspace,
    toolId: "fs.write",
    riskKey: "app/blocked.ts",
    boundary: "workspace",
  })
  const decision = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "fs.write",
    riskKey: "app/blocked.ts",
    permissionMode: "full",
    savedGrants: [{
      key: deniedKey,
      decision: "deny",
      source: "policy",
      reason: "Workspace policy denies this path.",
    }],
    environment: { available: true },
  })

  assert.equal(decision.status, "denied")
  assert.equal(decision.reasonCode, "grant_denied")
  assert.equal(decision.reason, "Workspace policy denies this path.")
})

test("wrong-boundary one-time allow grant does not satisfy approval-gated policy", () => {
  const pending = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "fs.write",
    riskKey: "app/page.tsx",
    permissionMode: "ask",
    environment: { available: true },
  })
  const wrongBoundaryGrant: CodevalancheToolPolicyGrant = {
    key: { ...pending.toolGrantKey, boundary: "run" },
    decision: "allow",
    source: "one_time",
  }

  const decision = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "fs.write",
    riskKey: "app/page.tsx",
    permissionMode: "ask",
    oneTimeGrants: [wrongBoundaryGrant],
    environment: { available: true },
  })

  assert.equal(decision.status, "requiresApproval")
  assert.equal(decision.reasonCode, "approval_required")
  assert.equal(decision.evidence.matchedGrant, undefined)
})

test("wrong-boundary deny grant does not override otherwise allowed policy", () => {
  const deniedKey = buildCodevalancheToolGrantKey({
    actor: BASE_CONTEXT.actor,
    workspace: BASE_CONTEXT.workspace,
    toolId: "fs.write",
    riskKey: "app/page.tsx",
    boundary: "run",
  })

  const decision = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "fs.write",
    riskKey: "app/page.tsx",
    permissionMode: "edit",
    savedGrants: [{
      key: deniedKey,
      decision: "deny",
      source: "policy",
      reason: "Run-scoped policy should not deny workspace writes.",
    }],
    environment: { available: true },
  })

  assert.equal(decision.status, "allowed")
  assert.equal(decision.reasonCode, "permission_mode_allowed")
  assert.equal(decision.evidence.matchedGrant, undefined)
})

test("grant boundary is strict even when other grant key fields use wildcards", () => {
  const wildcardBoundaryGrant: CodevalancheToolPolicyGrant = {
    key: {
      toolId: "fs.write",
      riskKey: "*",
      workspaceHash: "*",
      actorId: "*",
      boundary: "run",
    },
    decision: "allow",
    source: "one_time",
  }

  const decision = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "fs.write",
    riskKey: "app/page.tsx",
    permissionMode: "ask",
    oneTimeGrants: [wildcardBoundaryGrant],
    environment: { available: true },
  })

  assert.equal(decision.status, "requiresApproval")
  assert.equal(decision.reasonCode, "approval_required")
  assert.equal(decision.evidence.matchedGrant, undefined)
})

test("browser-preview helper accepts only an exact one-time technical approval", () => {
  const noGrant = resolveCodevalancheStudioPreviewStartApproval({
    workspaceId: "workspace-a",
  })
  const once = resolveCodevalancheStudioPreviewStartApproval({
    workspaceId: "workspace-a",
    approval: buildCodevalancheStudioPreviewStartApproval({
      workspaceId: "workspace-a",
    }),
  })
  const wrongWorkspace = resolveCodevalancheStudioPreviewStartApproval({
    workspaceId: "workspace-a",
    approval: buildCodevalancheStudioPreviewStartApproval({
      workspaceId: "workspace-b",
    }),
  })
  const resolverFullMode = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "browser-preview",
    riskKey: "start",
    permissionMode: "full",
    environment: { available: true },
  })
  const resolverAskMode = resolveCodevalancheToolPolicyDecision({
    ...BASE_CONTEXT,
    toolId: "browser-preview",
    riskKey: "start",
    permissionMode: "ask",
    environment: { available: true },
  })

  assert.equal(noGrant.status, "approval_required")
  assert.equal(once.status, "allow")
  assert.equal(wrongWorkspace.status, "approval_required")
  assert.equal(resolverFullMode.status, "allowed")
  assert.equal(resolverAskMode.status, "requiresApproval")
})
