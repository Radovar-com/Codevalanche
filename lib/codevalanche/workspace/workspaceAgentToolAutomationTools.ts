/**
 * workspaceAgentToolAutomationTools.ts
 *
 * The automation half of the harness surface. Automations are Codevalanche-native
 * (`lib/desktop/codevalancheDesktopAutomation*.ts`) -- no third-party checkout is
 * involved in reading or toggling one, which is why this surface was never
 * actually blocked on one.
 *
 * The scope is deliberately lopsided: an agent may LIST and READ automations
 * and their run history freely, and may perform exactly one mutation
 * (enable/disable), which is refused without a replayable authority grant.
 * Creating an automation, rewriting its instructions, or changing its schedule
 * is not exposed at all -- an agent that can write its own schedule is a
 * runaway, and the cheapest way to keep that impossible is to have no verb for it.
 */

import { z } from "zod"

import {
  getCodevalancheDesktopAutomation,
  listCodevalancheDesktopAutomationRuns,
  listCodevalancheDesktopAutomations,
  updateCodevalancheDesktopAutomation,
} from "../../desktop/codevalancheDesktopAutomationStore.ts"
import type {
  CodevalancheDesktopAutomation,
  CodevalancheDesktopAutomationRun,
} from "../../desktop/codevalancheDesktopAutomationTypes.ts"
import type { CodevalancheAuthorityGrant } from "../../agent/codevalancheAuthorityGrant.ts"
import type { CodevalancheAgentToolPayloads, ToolInputRecord } from "./workspaceAgentToolResultTypes.ts"
import { getCodevalancheWorkspace } from "./workspaceStore.ts"

const AUTOMATION_LIST_MAX = 50
const AUTOMATION_RUN_LIST_MAX = 50
const AUTOMATION_RUN_SUMMARY_MAX_CHARS = 4_000
const AUTOMATION_ERROR_MAX_CHARS = 2_000

const ListAutomationsInputSchema = z.object({
  limit: z.number().int().min(1).max(AUTOMATION_LIST_MAX).prefault(AUTOMATION_LIST_MAX),
})

const ReadAutomationInputSchema = z.object({
  automationId: z.string().min(1).max(200),
  runLimit: z.number().int().min(0).max(20).prefault(5),
})

const ListAutomationRunsInputSchema = z.object({
  automationId: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(AUTOMATION_RUN_LIST_MAX).prefault(20),
})

const SetAutomationEnabledInputSchema = z.object({
  automationId: z.string().min(1).max(200),
  enabled: z.boolean(),
})

async function resolveAutomationWorkspaceRoot(workspaceId: string): Promise<string> {
  const workspace = await getCodevalancheWorkspace(workspaceId)
  return workspace.rootDir
}

function bound(value: string | undefined, max: number): string | null {
  if (typeof value !== "string") return null
  return value.length > max ? `${value.slice(0, max)}...` : value
}

/**
 * The projection an agent sees. `savedApprovals` is reduced to a count on
 * purpose: the entries are free-text patterns a human approved for a human's
 * reasons, and echoing them back to a model widens what the agent knows about
 * the user's approval surface for no read-side benefit.
 */
function projectAutomation(automation: CodevalancheDesktopAutomation) {
  return {
    id: automation.id,
    slug: automation.slug,
    name: automation.name,
    description: automation.description,
    enabled: automation.enabled,
    trigger: automation.trigger,
    modelId: automation.modelId,
    connectionId: automation.connectionId,
    harnessId: automation.harnessId,
    reasoningEffort: automation.reasoningEffort,
    runMode: automation.runMode,
    executionLocality: automation.executionLocality,
    retryPolicy: automation.retryPolicy,
    misfirePolicy: automation.misfirePolicy,
    cooldown: automation.cooldown,
    revision: automation.revision,
    createdAt: automation.createdAt,
    updatedAt: automation.updatedAt,
  }
}

function projectAutomationRun(run: CodevalancheDesktopAutomationRun) {
  return {
    runId: run.runId,
    automationId: run.automationId,
    conversationId: run.conversationId ?? null,
    triggerFired: run.triggerFired,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt ?? null,
    outcome: run.outcome,
    skipReason: run.skipReason ?? null,
    mode: run.mode,
    attempt: run.attempt ?? null,
    rootRunId: run.rootRunId ?? null,
    retryOfRunId: run.retryOfRunId ?? null,
    retryScheduledFor: run.retryScheduledFor ?? null,
    retryAttemptsExhausted: run.retryAttemptsExhausted === true,
    cancelRequestedAt: run.cancelRequestedAt ?? null,
    canceledAt: run.canceledAt ?? null,
    interruptedByRestart: run.interruptedByRestart === true,
    agentRunId: run.agentRunId ?? null,
    changedPathCount: run.changedPaths.length,
    findingCount: run.findings.length,
    definitionRevision: run.definition?.revision ?? null,
    definitionDigest: run.definition?.digest ?? null,
    resolvedModelId: run.resolvedModelId ?? null,
    summary: bound(run.summary, AUTOMATION_RUN_SUMMARY_MAX_CHARS),
    error: bound(run.error, AUTOMATION_ERROR_MAX_CHARS),
  }
}

export async function codevalancheListAutomationsTool(
  workspaceId: string,
  input: ToolInputRecord,
): Promise<{
  summary: string
  changedPaths: string[]
  payload: CodevalancheAgentToolPayloads["codevalanche_list_automations"]
}> {
  const parsed = ListAutomationsInputSchema.parse(input)
  const workspaceRoot = await resolveAutomationWorkspaceRoot(workspaceId)
  const automations = await listCodevalancheDesktopAutomations({ workspaceRoot })
  const returned = automations.slice(0, parsed.limit)
  return {
    summary: `Listed ${returned.length} of ${automations.length} workspace automations.`,
    changedPaths: [],
    payload: {
      source: "codevalanche.native-mcp-harness.automations.v1",
      automations: returned.map(projectAutomation),
      page: {
        total: automations.length,
        returned: returned.length,
        truncated: returned.length < automations.length,
      },
    },
  }
}

export async function codevalancheReadAutomationTool(
  workspaceId: string,
  input: ToolInputRecord,
): Promise<{
  summary: string
  changedPaths: string[]
  payload: CodevalancheAgentToolPayloads["codevalanche_read_automation"]
}> {
  const parsed = ReadAutomationInputSchema.parse(input)
  const workspaceRoot = await resolveAutomationWorkspaceRoot(workspaceId)
  const automation = await getCodevalancheDesktopAutomation({
    workspaceRoot,
    automationId: parsed.automationId,
  })
  if (!automation) {
    throw new Error(`codevalanche_automation_not_found:${parsed.automationId}`)
  }
  const runs = parsed.runLimit === 0
    ? []
    : await listCodevalancheDesktopAutomationRuns({
      workspaceRoot,
      automationId: automation.id,
      limit: parsed.runLimit,
    })
  return {
    summary: `Read automation ${automation.name} (revision ${automation.revision}, ${automation.enabled ? "enabled" : "disabled"}).`,
    changedPaths: [],
    payload: {
      source: "codevalanche.native-mcp-harness.automations.v1",
      automation: {
        ...projectAutomation(automation),
        instructions: automation.instructions,
      },
      recentRuns: runs.map(projectAutomationRun),
    },
  }
}

export async function codevalancheListAutomationRunsTool(
  workspaceId: string,
  input: ToolInputRecord,
): Promise<{
  summary: string
  changedPaths: string[]
  payload: CodevalancheAgentToolPayloads["codevalanche_list_automation_runs"]
}> {
  const parsed = ListAutomationRunsInputSchema.parse(input)
  const workspaceRoot = await resolveAutomationWorkspaceRoot(workspaceId)
  const all = await listCodevalancheDesktopAutomationRuns({
    workspaceRoot,
    automationId: parsed.automationId,
  })
  const returned = all.slice(0, parsed.limit)
  return {
    summary: `Read ${returned.length} of ${all.length} automation run records.`,
    changedPaths: [],
    payload: {
      source: "codevalanche.native-mcp-harness.automations.v1",
      automationId: parsed.automationId ?? null,
      runs: returned.map(projectAutomationRun),
      page: {
        total: all.length,
        returned: returned.length,
        truncated: returned.length < all.length,
      },
    },
  }
}

/**
 * The one automation mutation the harness exposes, and it fails closed.
 *
 * The authority check is repeated HERE rather than trusted from upstream: this
 * function is reachable from the tool dispatcher, and a dispatcher-only check is
 * one refactor away from being the only check. Denying on a missing grant is the
 * default path, not an exceptional one.
 */
export async function codevalancheSetAutomationEnabledTool(
  workspaceId: string,
  input: ToolInputRecord,
  authorityGrant?: CodevalancheAuthorityGrant | null,
): Promise<{
  summary: string
  changedPaths: string[]
  payload: CodevalancheAgentToolPayloads["codevalanche_set_automation_enabled"]
}> {
  if (!authorityGrant) {
    throw new Error(
      "authority.denied: changing an automation's enabled state requires a replayable authority grant.",
    )
  }
  const parsed = SetAutomationEnabledInputSchema.parse(input)
  const workspaceRoot = await resolveAutomationWorkspaceRoot(workspaceId)
  const existing = await getCodevalancheDesktopAutomation({
    workspaceRoot,
    automationId: parsed.automationId,
  })
  if (!existing) {
    throw new Error(`codevalanche_automation_not_found:${parsed.automationId}`)
  }
  const updated = await updateCodevalancheDesktopAutomation({
    workspaceRoot,
    automationId: parsed.automationId,
    patch: { enabled: parsed.enabled },
  })
  if (!updated) {
    throw new Error(`codevalanche_automation_update_failed:${parsed.automationId}`)
  }
  return {
    summary: `${parsed.enabled ? "Enabled" : "Disabled"} automation ${updated.name}.`,
    changedPaths: [],
    payload: {
      source: "codevalanche.native-mcp-harness.automations.v1",
      automation: projectAutomation(updated),
      previousEnabled: existing.enabled,
    },
  }
}
