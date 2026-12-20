import type { ZodType } from "zod"
import { createHash } from "node:crypto"

import type {
  CodevalancheWorkspaceAgentLoopHistory,
  CodevalancheWorkspaceAgentLoopRun,
} from "./workspaceSchemas.ts"
import {
  CodevalancheWorkspaceAgentLoopHistorySchema,
  CodevalancheWorkspaceAgentLoopRunSchema,
} from "./workspaceSchemas.ts"
import { resolveWorkspaceSessionActorMetadata } from "./workspaceActorMetadata.ts"
import { recordWorkspaceActivity } from "./workspaceActivity.ts"
import { createBoundedJsonLedger } from "./workspaceLedger.ts"
import { isCodevalancheWorkspaceAgentReadablePath } from "./workspacePathPolicy.ts"
import { memoizeCodevalancheWorkspaceRead } from "./workspaceRequestReadMemo.ts"
import { sanitizeCodevalancheWorkspaceCoordinationRecoveryChoice } from "./workspaceAgentCoordinationRecovery.ts"
import { readWorkspaceArchiveDeletionRecordsAtRoot } from "./workspaceArchiveDeletionRecords.ts"

const WORKSPACE_AGENT_LOOP_HISTORY_FILENAME = "agent-loops.json"
const WORKSPACE_AGENT_LOOP_HISTORY_MAX_RUNS = 60

const agentLoopHistoryLedger = createBoundedJsonLedger<
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceAgentLoopHistory
>({
  relativePath: `.creator/${WORKSPACE_AGENT_LOOP_HISTORY_FILENAME}`,
  entrySchema: CodevalancheWorkspaceAgentLoopRunSchema as unknown as ZodType<CodevalancheWorkspaceAgentLoopRun>,
  max: WORKSPACE_AGENT_LOOP_HISTORY_MAX_RUNS,
  dedupKey: (run) => run.id,
  document: {
    schema: CodevalancheWorkspaceAgentLoopHistorySchema as unknown as ZodType<CodevalancheWorkspaceAgentLoopHistory>,
    getEntries: (document) => document.runs,
    build: ({ workspaceId, entries, previousDocument }) => ({
      workspaceId: workspaceId ?? previousDocument?.workspaceId ?? "legacy:unknown",
      runs: entries,
    }),
  },
})

export function readWorkspaceAgentLoopHistory(input: {
  workspaceId: string
  workspaceRoot: string
}): Promise<CodevalancheWorkspaceAgentLoopHistory> {
  return readWorkspaceAgentLoopHistoryVersioned(input).then((read) => read.history)
}

/**
 * The agent-loop history with the version of exactly the bytes it was parsed
 * from (`BoundedJsonLedger.readDocumentVersioned`), for a reader that keys
 * derived work on it. One Studio render asked for this history three times
 * (page, conversation report, activity ledger); inside a render's read-memo
 * scope the first answer serves all three. Outside a scope this is the plain read.
 */
export function readWorkspaceAgentLoopHistoryVersioned(input: {
  workspaceId: string
  workspaceRoot: string
}): Promise<{ history: CodevalancheWorkspaceAgentLoopHistory; version: string }> {
  return memoizeCodevalancheWorkspaceRead(
    `agent-loop-history:${input.workspaceId}:${input.workspaceRoot}`,
    async () => {
      const read = await agentLoopHistoryLedger.readDocumentVersioned(input)
      const deleted = await readWorkspaceArchiveDeletionRecordsAtRoot(input)
      return {
        history: {
          ...read.document,
          runs: read.document.runs
            .filter((run) => !deleted.some((record) => record.conversationId === run.conversationId || record.runIds.includes(run.id)))
            .map(normalizeHistoricalSystemOnlyChangedPaths)
            .map(sanitizeAgentLoopRunPaths),
        },
        version: read.version + (deleted.length ? `:archive:${createHash("sha256").update(JSON.stringify(deleted)).digest("hex")}` : ""),
      }
    },
  )
}

export async function recordWorkspaceAgentLoopRun(input: {
  workspaceId: string
  workspaceRoot: string
  run: CodevalancheWorkspaceAgentLoopRun
}) {
  const entry: CodevalancheWorkspaceAgentLoopRun = {
    ...input.run,
    ...resolveWorkspaceSessionActorMetadata(),
  }
  let persistedEntry = entry
  await agentLoopHistoryLedger.update({
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
    updater: (runs) => {
      const existing = runs.find((candidate) => candidate.id === entry.id)
      if (!existing) return [...runs, entry]
      if (stableAgentLoopRunPayload(existing) !== stableAgentLoopRunPayload(entry)) {
        throw new Error(`codevalanche_workspace_agent_loop_run_id_conflict:${entry.id}`)
      }
      persistedEntry = existing
      return runs
    },
  })
  if (persistedEntry.changedPaths.length === 0) {
    await recordWorkspaceActivity({
      id: `cwae_agent_loop_${persistedEntry.id}`,
      workspaceId: input.workspaceId,
      workspaceRoot: input.workspaceRoot,
      source: "assistant_turn",
      actor: "assistant",
      summary: `Agent loop ${persistedEntry.id} completed without file changes: ${persistedEntry.summary}`,
      fileChanges: [],
      turnId: persistedEntry.id,
      createdAt: persistedEntry.completedAt,
    })
  }

  return persistedEntry
}

function stableAgentLoopRunPayload(run: CodevalancheWorkspaceAgentLoopRun) {
  const {
    actorUserId: _actorUserId,
    actorTenantId: _actorTenantId,
    requestId: _requestId,
    authProvider: _authProvider,
    entitlementSource: _entitlementSource,
    ...payload
  } = run
  return stableJson(payload)
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  if (!value || typeof value !== "object") return JSON.stringify(value) ?? "null"
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`)
    .join(",")}}`
}

function normalizeHistoricalSystemOnlyChangedPaths(run: CodevalancheWorkspaceAgentLoopRun): CodevalancheWorkspaceAgentLoopRun {
  if (
    run.changedPaths.length === 0 ||
    (run.systemChangedPaths?.length ?? 0) > 0 ||
    run.fallbackUsed !== true ||
    run.plan.writePaths.length > 0 ||
    run.plan.preflight.status !== "blocked" ||
    run.plan.preflight.acceptedWriteCount > 0
  ) {
    return run
  }

  return {
    ...run,
    changedPaths: [],
    systemChangedPaths: [...new Set(run.changedPaths)],
  }
}

function sanitizeAgentLoopRunPaths(run: CodevalancheWorkspaceAgentLoopRun): CodevalancheWorkspaceAgentLoopRun {
  const changeScope = run.plan.changeScope
  const finalization = run.finalization
  const runtimeFixPlan = run.verification.runtimeFixPlan
  return {
    ...run,
    ...(run.evaluationReport
      ? {
          evaluationReport: {
            ...run.evaluationReport,
            findings: run.evaluationReport.findings.map((finding) => ({
              ...finding,
              ...(finding.path && isCodevalancheWorkspaceAgentReadablePath(finding.path)
                ? { path: finding.path }
                : { path: undefined }),
            })),
          },
        }
      : {}),
    changedPaths: filterReadablePaths(run.changedPaths),
    ...(run.systemChangedPaths
      ? { systemChangedPaths: filterReadablePaths(run.systemChangedPaths) }
      : {}),
    steps: run.steps.map((step) => ({
      ...step,
      changedPaths: filterReadablePaths(step.changedPaths),
    })),
    iterations: run.iterations.map((iteration) => ({
      ...iteration,
      changedPaths: filterReadablePaths(iteration.changedPaths),
    })),
    plan: {
      ...run.plan,
      readPaths: filterReadablePaths(run.plan.readPaths),
      writePaths: filterReadablePaths(run.plan.writePaths),
      intent: {
        ...run.plan.intent,
        candidateReadPaths: filterReadablePaths(run.plan.intent.candidateReadPaths),
        suggestedWritePaths: filterReadablePaths(run.plan.intent.suggestedWritePaths),
      },
      intakeAlignment: {
        ...run.plan.intakeAlignment,
        routeTargets: filterReadablePaths(run.plan.intakeAlignment.routeTargets),
        contractTargets: filterReadablePaths(run.plan.intakeAlignment.contractTargets),
      },
      ...(changeScope
        ? {
            changeScope: {
              ...changeScope,
              targetPaths: filterReadablePaths(changeScope.targetPaths),
              allowedWritePaths: filterReadablePaths(changeScope.allowedWritePaths),
              readBeforeWritePaths: filterReadablePaths(changeScope.readBeforeWritePaths),
              blockedWritePaths: filterReadablePaths(changeScope.blockedWritePaths),
              routeTargets: filterReadablePaths(changeScope.routeTargets),
            },
          }
        : {}),
      preflight: {
        ...run.plan.preflight,
        files: run.plan.preflight.files.filter((file) =>
          isCodevalancheWorkspaceAgentReadablePath(file.path)
        ),
        rejectedFiles: run.plan.preflight.rejectedFiles.filter((file) =>
          isCodevalancheWorkspaceAgentReadablePath(file.path)
        ),
      },
    },
    verification: {
      ...run.verification,
      runtimeFixPlan: {
        ...runtimeFixPlan,
        candidatePaths: filterReadablePaths(runtimeFixPlan.candidatePaths),
        issues: runtimeFixPlan.issues
          .map((issue) => ({
            ...issue,
            candidatePaths: filterReadablePaths(issue.candidatePaths),
          }))
          .filter((issue, index) =>
            runtimeFixPlan.issues[index]?.candidatePaths.length === 0 || issue.candidatePaths.length > 0
          ),
      },
    },
    qualityFollowUp: {
      ...run.qualityFollowUp,
      targetPaths: filterReadablePaths(run.qualityFollowUp.targetPaths),
      changedPaths: filterReadablePaths(run.qualityFollowUp.changedPaths),
    },
    runtimeDiagnostics: {
      ...run.runtimeDiagnostics,
      targetPaths: filterReadablePaths(run.runtimeDiagnostics.targetPaths),
      changedPaths: filterReadablePaths(run.runtimeDiagnostics.changedPaths),
    },
    ...(finalization
      ? {
          finalization: {
            ...finalization,
            changedPaths: filterReadablePaths(finalization.changedPaths),
            conformance: {
              ...finalization.conformance,
              blockingIssues: finalization.conformance.blockingIssues.filter((issue) =>
                isCodevalancheWorkspaceAgentReadablePath(issue.sourceFile)
              ),
              warnings: finalization.conformance.warnings.filter((issue) =>
                isCodevalancheWorkspaceAgentReadablePath(issue.sourceFile)
              ),
            },
          },
        }
      : {}),
    promptContext: {
      ...run.promptContext,
      omittedInventory: run.promptContext.omittedInventory.filter((file) =>
        isCodevalancheWorkspaceAgentReadablePath(file.path)
      ),
      coordinationRecovery: run.promptContext.coordinationRecovery
        ? sanitizeCodevalancheWorkspaceCoordinationRecoveryChoice(run.promptContext.coordinationRecovery)
        : null,
    },
    ...(run.visualDiff
      ? {
          visualDiff: {
            ...run.visualDiff,
            changedPaths: filterReadablePaths(run.visualDiff.changedPaths),
          },
        }
      : {}),
  }
}

function filterReadablePaths(paths: string[]) {
  return paths.filter(isCodevalancheWorkspaceAgentReadablePath)
}
