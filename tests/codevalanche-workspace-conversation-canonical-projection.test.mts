// FIRST, and it must stay first: these cases drive the real workspace path, which
// resolves a tenant through the identity adapter. `node --test` sets no NODE_ENV,
// and an unset NODE_ENV is no longer a fence (PLB-2), so without this the adapter
// refuses with "tenant context is missing outside the request boundary".
import "./_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { buildWorkspaceConversationReport } from "../lib/codevalanche/workspace/workspaceConversation.ts"
import { createWorkspaceConversation } from "../lib/codevalanche/workspace/workspaceConversations.ts"
import { appendWorkspaceConversationMessages } from "../lib/codevalanche/workspace/workspaceConversationMessages.ts"
import { recordWorkspaceAgentLoopRun } from "../lib/codevalanche/workspace/workspaceAgentLoopHistory.ts"
import { createCodevalancheWorkspace } from "../lib/codevalanche/workspace/workspaceStore.ts"
import { createServerConversationTurnLedger } from "../lib/codevalanche/workspace/conversationTurnLedger.ts"
import {
  buildCodevalancheConversationTurnHashes,
  type CodevalancheConversationTurnExecutedMetadata,
} from "../lib/codevalanche/workspace/conversationTurnLedgerContract.ts"
import { resolveTextModelProviderId } from "../lib/ai/textModelProviderIds.ts"
import { formatAgentLoopConversationBody } from "../lib/codevalanche/workspace/workspaceConversationAgentLoopFormatting.ts"
import {
  CodevalancheWorkspaceAgentLoopRunSchema,
  type CodevalancheWorkspaceAgentLoopRun,
} from "../lib/codevalanche/workspace/workspaceSchemas.ts"

const AT = "2026-07-13T00:00:00.000Z"

test("conversation report hides coordinated runs until exact canonical acceptance and fails closed on corrupt evidence", async () => {
  await withTempRoots(async ({ userDataRoot }) => {
    const workspace = await createCodevalancheWorkspace({
      name: "Canonical projection",
      templateId: "general_code_project",
    })
    const conversation = await createWorkspaceConversation({
      workspaceId: workspace.id,
      title: "Projection",
    })
    const coordinated = buildRun({
      id: "run-coordinated",
      driverRunId: "driver-coordinated",
      workspaceId: workspace.id,
      conversationId: conversation.id,
    })
    const legacy = buildRun({
      id: "run-legacy",
      workspaceId: workspace.id,
      conversationId: conversation.id,
    })
    await recordWorkspaceAgentLoopRun({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      run: coordinated,
    })
    await recordWorkspaceAgentLoopRun({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      run: legacy,
    })
    await appendWorkspaceConversationMessages({
      workspaceId: workspace.id,
      conversationId: conversation.id,
      messages: [{
        id: "persisted-coordinated-assistant",
        conversationId: conversation.id,
        role: "assistant",
        title: "Answer",
        body: formatAgentLoopConversationBody(coordinated),
        createdAt: AT,
        modelId: coordinated.modelId,
        runId: coordinated.id,
      }],
    })

    const beforeAcceptance = await buildWorkspaceConversationReport(workspace.id, conversation.id)
    assert.ok(beforeAcceptance.entries.some((entry) => entry.relatedId === legacy.id))
    assert.ok(beforeAcceptance.entries.every((entry) => entry.relatedId !== coordinated.id))

    const ledger = createServerConversationTurnLedger({
      rootDir: path.join(userDataRoot, "context-os"),
      identity: {
        tenantId: workspace.tenantId,
        workspaceId: workspace.id,
        conversationId: conversation.id,
      },
    })
    await ledger.initialize()
    const reservation = await ledger.reserve({
      driverRunId: coordinated.driverRunId!,
      turnKey: coordinated.driverRunId!,
    })
    assert.equal(reservation.state, "reserved")
    if (reservation.state !== "reserved") throw new Error(`reservation_${reservation.state}`)
    const userMessage = { id: "canonical-user", body: coordinated.prompt, createdAt: AT }
    const assistantMessage = {
      id: "canonical-assistant",
      body: formatAgentLoopConversationBody(coordinated),
      createdAt: AT,
    }
    await ledger.accept({
      handle: reservation.handle,
      runId: coordinated.id,
      userMessage,
      assistantMessage,
      replayFacts: [],
      hashes: buildCodevalancheConversationTurnHashes({ userMessage, assistantMessage, replayFacts: [] }),
      executed: executedMetadata(coordinated),
      providerOpaqueReference: null,
    })

    const afterAcceptance = await buildWorkspaceConversationReport(workspace.id, conversation.id)
    assert.ok(afterAcceptance.entries.some((entry) => entry.relatedId === coordinated.id))

    await fs.appendFile(ledger.ledgerFile, "{\"partial\":", "utf8")
    const afterCorruption = await buildWorkspaceConversationReport(workspace.id, conversation.id)
    assert.ok(afterCorruption.entries.some((entry) => entry.relatedId === legacy.id))
    assert.ok(afterCorruption.entries.every((entry) => entry.relatedId !== coordinated.id))
  })
})

/** The executed-run facts a canonical turn records for this run. */
function executedMetadata(run: CodevalancheWorkspaceAgentLoopRun): CodevalancheConversationTurnExecutedMetadata {
  const executedModelId = run.modelRouting?.executedModelId || run.modelId
  return {
    providerId: resolveTextModelProviderId(executedModelId),
    selectedModelId: run.modelId,
    executedModelId,
    reasoningEffort: run.reasoningEffort ?? run.replay?.model.reasoningEffort ?? null,
    requestedMode: run.modeResolution.requestedMode,
    resolvedMode: run.modeResolution.effectiveMode,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    terminalStatus: run.status,
    fallbackUsed: run.fallbackUsed,
    responseContract: run.evaluationReport?.responseContract ?? run.plan.responseContract ?? null,
  }
}

function buildRun(input: {
  id: string
  driverRunId?: string
  workspaceId: string
  conversationId: string
}): CodevalancheWorkspaceAgentLoopRun {
  return CodevalancheWorkspaceAgentLoopRunSchema.parse({
    id: input.id,
    driverRunId: input.driverRunId,
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    prompt: `Prompt for ${input.id}`,
    summary: `Answer for ${input.id}`,
    status: "completed",
    modelId: "claude:claude-sonnet-5",
    reasoningEffort: "extra_high",
    fallbackUsed: false,
    mode: "chat",
    modeResolution: {
      requestedMode: "chat",
      effectiveMode: "chat",
      detectorSignal: "none",
      detectorReason: "Explicit chat request.",
      matchedText: null,
      overridden: false,
    },
    changedPaths: [],
    steps: [],
    plan: {
      objective: "Answer naturally.",
      planSteps: [],
      readPaths: [],
      writePaths: [],
      riskLevel: "low",
      generatedBy: "model",
      rationale: "Natural answer.",
      responseContract: { status: "valid", invocationCount: 1, issue: null },
    },
    readiness: {
      overallStatus: "pass",
      readyForDeveloperReview: true,
      readyForZipHandoff: false,
      blockingCount: 0,
      warningCount: 0,
    },
    startedAt: AT,
    completedAt: AT,
    durationMs: 0,
    actorUserId: "legacy:unknown",
    actorTenantId: "legacy:unknown",
    requestId: "legacy:unknown",
    authProvider: "legacy:unknown",
    entitlementSource: "legacy:unknown",
  })
}

async function withTempRoots(
  callback: (roots: { workspaceRoot: string; userDataRoot: string }) => Promise<void>,
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-canonical-projection-"))
  const workspaceRoot = path.join(root, "workspaces")
  const userDataRoot = path.join(root, "user-data")
  await fs.mkdir(workspaceRoot, { recursive: true })
  await fs.mkdir(userDataRoot, { recursive: true })
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  const previousUserDataRoot = process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR
  process.env.CODEVALANCHE_WORKSPACE_ROOT = workspaceRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR = userDataRoot
  try {
    await callback({ workspaceRoot, userDataRoot })
  } finally {
    restoreEnv("CODEVALANCHE_WORKSPACE_ROOT", previousWorkspaceRoot)
    restoreEnv("CODEVALANCHE_WORKSPACE_GIT_INIT", previousGitInit)
    restoreEnv("CODEVALANCHE_DESKTOP_USER_DATA_DIR", previousUserDataRoot)
    await fs.rm(root, { recursive: true, force: true })
  }
}

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}
