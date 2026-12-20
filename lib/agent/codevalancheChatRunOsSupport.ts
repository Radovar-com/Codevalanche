import {
  buildCodevalancheRunAdapterDefaults,
  buildCodevalancheRunReceiptSet,
  toCodevalancheRunId,
  type CodevalancheRunCurrentViewModelProjection,
  type CodevalancheRunPermissionMode,
  type CodevalancheRunReceiptSet,
} from "../codevalanche/run-os/index.ts"
import type {
  CodevalancheAgentEvent,
  CodevalancheAgentPermission,
  CodevalancheAgentRunStartedPayload,
  CodevalancheAgentRunState,
} from "./codevalancheAgentPlatformKernel.ts"
import { isRecord } from "../isRecord.ts"

export type CodevalancheAgentRunOsProjectionBundle = {
  projection: CodevalancheRunCurrentViewModelProjection
  receipts: CodevalancheRunReceiptSet
}

export function prepareCodevalancheChatRunOsProjection(input: {
  state: CodevalancheAgentRunState
  events: readonly CodevalancheAgentEvent[]
  generatedAt: string
}) {
  const runId = input.state.runId || input.events[0]?.runId || null
  if (!runId) return null

  const started = findRunStartedPayload(input.events)
  const workspace = input.state.workspace || started?.workspace || null
  const actor = mapCodevalancheRunActor(input.state.actor || started?.actor || null)
  const workspaceId = workspace?.id || "unknown-workspace"
  const conversationId = workspace?.conversationId || input.state.goal?.conversationId || runId
  const modelId = input.state.engine?.selectedModelId || started?.engine?.selectedModelId || null
  const permissionMode = inferCodevalancheRunPermissionMode(
    input.state.effectivePermissions.length ? input.state.effectivePermissions : input.state.permissionSnapshot,
  )
  const defaults = buildCodevalancheRunAdapterDefaults({
    runId,
    runKind: "main",
    workspaceId,
    conversationId,
    actor,
    permissionMode,
    modelId,
    timestamp: input.generatedAt,
  })
  const known = collectCodevalancheRunReceiptKnownInputs(input.state, input.events)

  return {
    defaults,
    activeContext: { runId, workspaceId, conversationId },
    receipts: buildCodevalancheRunReceiptSet({
      runId: toCodevalancheRunId(runId),
      context: defaults.context,
      generatedAt: input.generatedAt,
      generationId: codevalancheRunReceiptGenerationId(runId, input.events, input.generatedAt),
      known,
    }),
  }
}

function codevalancheRunReceiptGenerationId(
  runId: string,
  events: readonly CodevalancheAgentEvent[],
  fallbackTimestamp: string,
): string {
  const latest = events.reduce<CodevalancheAgentEvent | null>((current, event) => {
    if (!current || event.seq > current.seq) return event
    return current
  }, null)
  return `${runId}:${latest?.seq ?? 0}:${latest?.ts || fallbackTimestamp}`
}

function findRunStartedPayload(events: readonly CodevalancheAgentEvent[]): CodevalancheAgentRunStartedPayload | null {
  const payload = events.find((event) => event.kind === "run.started")?.payload
  return isRecord(payload) ? payload as CodevalancheAgentRunStartedPayload : null
}

function mapCodevalancheRunActor(actor: CodevalancheAgentRunStartedPayload["actor"] | null) {
  if (actor?.kind === "service_account") return { id: actor.id, kind: "service_account" as const }
  return { id: actor?.id || "local-user", kind: "local_user" as const }
}

function inferCodevalancheRunPermissionMode(permissions: readonly CodevalancheAgentPermission[]): CodevalancheRunPermissionMode {
  if (permissions.some((permission) => permission.scope === "terminal.exec" && permission.grant !== "deny")) {
    return "full"
  }
  if (permissions.some((permission) => permission.scope === "fs.write" && (permission.grant === "auto" || permission.grant === "batch"))) {
    return "edit"
  }
  if (permissions.some((permission) => permission.scope === "fs.write" || permission.scope === "remote.execute")) {
    return "ask"
  }
  if (permissions.some((permission) => permission.scope === "fs.read" || permission.scope === "model.invoke")) {
    return "plan"
  }
  return "unknown"
}

function collectCodevalancheRunReceiptKnownInputs(
  state: CodevalancheAgentRunState,
  events: readonly CodevalancheAgentEvent[],
): NonNullable<Parameters<typeof buildCodevalancheRunReceiptSet>[0]["known"]> {
  const filesUsed = new Set<string>()
  const searches = new Set<string>()
  const commands = new Set<string>()
  const approvals = new Set<string>(state.pendingApprovalIds)
  const capabilities = new Set<string>()
  let inputTokens: number | null = null
  let outputTokens: number | null = null

  for (const toolCall of state.toolCalls) {
    capabilities.add(toolCall.capabilityId)
    collectToolInputReceiptFacts(toolCall.input, filesUsed, searches, commands)
    const usage = readUsageReceiptFacts(toolCall.output)
    if (usage.inputTokens !== null) inputTokens = (inputTokens || 0) + usage.inputTokens
    if (usage.outputTokens !== null) outputTokens = (outputTokens || 0) + usage.outputTokens
  }

  for (const decision of state.externalDiffDecisions) {
    approvals.add(decision.approvalId)
    for (const changedPath of decision.changedPaths) filesUsed.add(changedPath)
  }

  for (const event of events) {
    const payload = isRecord(event.payload) ? event.payload : {}
    const capabilityId = readString(payload.capabilityId)
    if (capabilityId) capabilities.add(capabilityId)
    const approvalId = readString(payload.approvalId)
    if (approvalId) approvals.add(approvalId)
    collectToolInputReceiptFacts(payload.input, filesUsed, searches, commands)
    const usage = readUsageReceiptFacts(payload.output)
    if (usage.inputTokens !== null) inputTokens = (inputTokens || 0) + usage.inputTokens
    if (usage.outputTokens !== null) outputTokens = (outputTokens || 0) + usage.outputTokens
  }

  return {
    filesUsed: sortedOrUndefined(filesUsed),
    searches: sortedOrUndefined(searches),
    commands: sortedOrUndefined(commands),
    approvals: sortedOrUndefined(approvals),
    capabilities: sortedOrUndefined(capabilities),
    selectedModelId: state.engine?.selectedModelId || null,
    inputTokens,
    outputTokens,
  }
}

function collectToolInputReceiptFacts(
  value: unknown,
  filesUsed: Set<string>,
  searches: Set<string>,
  commands: Set<string>,
) {
  const input = isRecord(value) ? value : {}
  const relativePath = readString(input.relativePath)
  if (relativePath) filesUsed.add(relativePath)
  const query = readString(input.query)
  if (query) searches.add(query)
  const command = readString(input.command)
  if (command) commands.add(command)
}

function readUsageReceiptFacts(value: unknown): {
  inputTokens: number | null
  outputTokens: number | null
} {
  const output = isRecord(value) ? value : {}
  const usage = isRecord(output.usage) ? output.usage : output
  return {
    inputTokens: readFiniteNumber(usage.inputTokens ?? usage.input_tokens),
    outputTokens: readFiniteNumber(usage.outputTokens ?? usage.output_tokens),
  }
}

function sortedOrUndefined(values: Set<string>): string[] | undefined {
  return values.size ? [...values].sort() : undefined
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}
