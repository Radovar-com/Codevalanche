import { normalizeCodevalancheComposerExecutionContext } from "../codevalanche/workspace/workspaceExecutionContextSchema.ts"
import { normalizeCodevalancheAgentExternalRunSelection } from "./codevalancheAgentRunSelection.ts"
import type {
  CodevalancheAgentExternalAgentRunInput,
  CodevalancheAgentFsListDirInput,
  CodevalancheAgentFsReadFileInput,
  CodevalancheAgentFsWriteFileInput,
  CodevalancheAgentGitDiffInput,
  CodevalancheAgentGitStatusInput,
  CodevalancheAgentModelInvokeInput,
  CodevalancheAgentPlannerProposeInput,
  CodevalancheAgentTerminalExecInput,
} from "./codevalancheAgentPlatformKernel.ts"
import { CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT } from "../codevalanche/workspace/schemas/shared.ts"
import { normalizeCodevalancheProjectsInputMetadata } from "../projects/codevalancheProjectsInputMarker.ts"

export function normalizeReadInput(input: unknown): Required<CodevalancheAgentFsReadFileInput> {
  const value = input as CodevalancheAgentFsReadFileInput
  return {
    relativePath: String(value.relativePath || ""),
    encoding: "utf8",
  }
}

export function normalizeListDirInput(input: unknown): Required<CodevalancheAgentFsListDirInput> {
  const value = input as CodevalancheAgentFsListDirInput
  const maxEntries = typeof value.maxEntries === "number" && value.maxEntries > 0 ? Math.floor(value.maxEntries) : 100
  return {
    relativePath: String(value.relativePath || "."),
    maxEntries,
  }
}

export function normalizeWriteInput(input: unknown): Required<CodevalancheAgentFsWriteFileInput> {
  const value = input as CodevalancheAgentFsWriteFileInput
  return {
    relativePath: String(value.relativePath || ""),
    content: String(value.content || ""),
    encoding: "utf8",
  }
}

export function normalizeTerminalInput(input: unknown): CodevalancheAgentTerminalExecInput & {
  command: string
  cwd: string
  shell: NonNullable<CodevalancheAgentTerminalExecInput["shell"]>
} {
  const value = input as CodevalancheAgentTerminalExecInput
  return {
    command: String(value.command || ""),
    cwd: String(value.cwd || ""),
    shell: value.shell || "powershell",
    riskApproval: value.riskApproval,
  }
}

export function normalizeGitStatusInput(input: unknown): Required<CodevalancheAgentGitStatusInput> {
  const value = input as CodevalancheAgentGitStatusInput
  return {
    porcelain: value.porcelain !== false,
  }
}

export function normalizeGitDiffInput(input: unknown): Required<CodevalancheAgentGitDiffInput> {
  const value = input as CodevalancheAgentGitDiffInput
  const maxBytes = typeof value.maxBytes === "number" && value.maxBytes > 0 ? Math.floor(value.maxBytes) : 200_000
  return {
    relativePath: String(value.relativePath || ""),
    staged: value.staged === true,
    maxBytes,
  }
}

export function normalizeModelInvokeInput(input: unknown): CodevalancheAgentModelInvokeInput {
  const value = input as CodevalancheAgentModelInvokeInput
  return {
    providerId: String(value.providerId || ""),
    modelId: String(value.modelId || ""),
    messages: Array.isArray(value.messages)
      ? value.messages.map((message) => ({
          role: message.role === "system" || message.role === "assistant" ? message.role : "user",
          content: String(message.content || ""),
        }))
      : [],
    displayPrompt: typeof value.displayPrompt === "string" ? value.displayPrompt : undefined,
    temperature: typeof value.temperature === "number" ? value.temperature : undefined,
    maxTokens: typeof value.maxTokens === "number" ? value.maxTokens : undefined,
    maxContextTokens: typeof value.maxContextTokens === "number" ? value.maxContextTokens : undefined,
    reasoningEffort: normalizeCodevalancheAgentReasoningEffort(value.reasoningEffort),
    requestTimeoutMs: normalizeCodevalancheAgentModelTimeoutMs(value.requestTimeoutMs),
    firstChunkTimeoutMs: normalizeCodevalancheAgentModelTimeoutMs(value.firstChunkTimeoutMs),
    interTokenTimeoutMs: normalizeCodevalancheAgentModelTimeoutMs(value.interTokenTimeoutMs),
  }
}

function normalizeCodevalancheAgentReasoningEffort(value: unknown): CodevalancheAgentModelInvokeInput["reasoningEffort"] {
  return typeof value === "string" && value.length > 0 && value.length <= 64 && value === value.trim()
    ? value
    : undefined
}

function normalizeCodevalancheAgentModelTimeoutMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
}

export function normalizePlannerInput(input: unknown): Required<CodevalancheAgentPlannerProposeInput> {
  const value = input as CodevalancheAgentPlannerProposeInput
  return {
    goal: String(value.goal || ""),
    context: String(value.context || ""),
    availableCapabilities: Array.isArray(value.availableCapabilities)
      ? value.availableCapabilities.map((capability) => String(capability))
      : [],
  }
}

export function normalizeExternalAgentRunInput(
  input: unknown,
): CodevalancheAgentExternalAgentRunInput & { workspaceRoot: string; prompt: string; displayPrompt: string; attachmentBatchId: string; attachmentIds: string[] } {
  const value = input as CodevalancheAgentExternalAgentRunInput
  const reasoningEffort = normalizeCodevalancheAgentReasoningEffort(value.reasoningEffort)
  const nativeParameter = normalizeNativeParameter(value.nativeParameter)
  const executionContext = normalizeCodevalancheComposerExecutionContext(value.executionContext)
  const attachmentIdentity = normalizeExternalAgentAttachmentIdentity(value)
  return {
      workspaceRoot: String(value.workspaceRoot || ""),
      prompt: typeof value.prompt === "string" ? value.prompt : "",
      displayPrompt: typeof value.displayPrompt === "string" ? value.displayPrompt : "",
      ...normalizeCodevalancheAgentExternalRunSelection(value),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(nativeParameter ? { nativeParameter } : {}),
    ...(executionContext ? { executionContext } : {}),
    ...normalizeCodevalancheProjectsInputMetadata(value),
      attachmentBatchId: attachmentIdentity.attachmentBatchId,
    attachmentIds: attachmentIdentity.attachmentIds,
  }
}

function normalizeNativeParameter(
  value: unknown,
): CodevalancheAgentExternalAgentRunInput["nativeParameter"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  return typeof record.name === "string"
    && record.name.length > 0
    && record.name.length <= 128
    && typeof record.value === "string"
    && record.value.length > 0
    && record.value.length <= 256
    ? { name: record.name, value: record.value }
    : undefined
}

/**
 * One cap, one source. fc8d7c1e5 raised the chat attachment cap to 12 in the
 * storage schemas and missed this execution door, so uploads were accepted
 * that the native run could never bind.
 */
const CODEVALANCHE_AGENT_EXTERNAL_AGENT_ATTACHMENT_MAX_COUNT =
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT

const EXTERNAL_AGENT_ATTACHMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,96}$/

/**
 * Trusted-channel attachment identity for native external runs. Clients may
 * send only opaque IDs; anything else (paths, bytes, malformed or oversized
 * identity) fails closed before a provider is started.
 */
export function normalizeExternalAgentAttachmentIdentity(input: unknown): {
  attachmentBatchId: string
  attachmentIds: string[]
} {
  const value = (typeof input === "object" && input !== null ? input : {}) as {
    attachmentBatchId?: unknown
    attachmentIds?: unknown
  }
  const rawBatchId = value.attachmentBatchId
  if (rawBatchId !== undefined && rawBatchId !== null && typeof rawBatchId !== "string") {
    throw new Error("external_agent_attachment_identity_invalid:attachmentBatchId_must_be_string")
  }
  const attachmentBatchId = typeof rawBatchId === "string" ? rawBatchId.trim() : ""
  if (attachmentBatchId && !EXTERNAL_AGENT_ATTACHMENT_ID_PATTERN.test(attachmentBatchId)) {
    throw new Error("external_agent_attachment_identity_invalid:attachmentBatchId_malformed")
  }

  const rawIds = value.attachmentIds
  if (rawIds !== undefined && rawIds !== null && !Array.isArray(rawIds)) {
    throw new Error("external_agent_attachment_identity_invalid:attachmentIds_must_be_array")
  }
  const attachmentIds: string[] = []
  for (const candidate of Array.isArray(rawIds) ? rawIds : []) {
    if (typeof candidate !== "string") {
      throw new Error("external_agent_attachment_identity_invalid:attachmentIds_must_be_strings")
    }
    const trimmed = candidate.trim()
    if (!trimmed) continue
    if (!EXTERNAL_AGENT_ATTACHMENT_ID_PATTERN.test(trimmed)) {
      throw new Error("external_agent_attachment_identity_invalid:attachment_id_malformed")
    }
    if (!attachmentIds.includes(trimmed)) attachmentIds.push(trimmed)
  }
  if (attachmentIds.length > CODEVALANCHE_AGENT_EXTERNAL_AGENT_ATTACHMENT_MAX_COUNT) {
    throw new Error("external_agent_attachment_identity_invalid:attachmentIds_over_limit")
  }
  return { attachmentBatchId, attachmentIds }
}
