import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import type { StudioChatPromptDraft } from "../../_state/studioReducer.ts"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import type { CodevalancheAgentDefaultChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import { isCodevalancheAgentDefaultRunChoice, readCodevalancheAgentDefaultRunSelection } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import { StudioContainerError } from "./studioContainerErrors.ts"

export type AgentChatQueuedPromptMoveDirection = "up" | "down"
/**
 * The one queue cap. `codevalancheStudioComposerFollowUpQueueModel.ts` imports it
 * from here and layers the dedupe / cancel-all / run-end policy on top, so this
 * file deliberately does NOT import that model back: the constant below is read
 * at module-evaluation time, and a cycle would put it in the temporal dead zone
 * for whichever module the bundler enters first. Policy consumers import the
 * model; the model imports this number. One direction only.
 */
export const STUDIO_CHAT_QUEUED_PROMPT_LIMIT = 20

export function formatAgentChatQueuedPromptLimitMessage() {
  return studioT("studio.queue.full", { limit: STUDIO_CHAT_QUEUED_PROMPT_LIMIT })
}

export function buildAgentChatQueuedPromptDraft(input: {
  id: string
  conversationId: string
  body: string
  createdAt: string
  workspaceRevision: string | undefined
  modelId: string
  modelChoice?: StudioChatPromptDraft["modelChoice"]
  reasoningEffort: StudioChatPromptDraft["reasoningEffort"]
  mode: StudioChatPromptDraft["mode"]
  attachments?: StudioChatPromptDraft["attachments"]
  attachmentBatchId?: string
  nativeParameter?: StudioChatPromptDraft["nativeParameter"]
  nativeParameterBindingKey?: StudioChatPromptDraft["nativeParameterBindingKey"]
  /** Canonical composer reference spellings; a queued turn carries its own. */
  references?: readonly string[]
}): StudioChatPromptDraft {
  const attachments = input.attachments || []
  return {
    id: input.id,
    conversationId: input.conversationId,
    body: input.body,
    createdAt: input.createdAt,
    workspaceRevision: input.workspaceRevision,
    attachments,
    modelId: input.modelId,
    ...(input.modelChoice ? { modelChoice: input.modelChoice } : {}),
    ...(input.nativeParameter && input.nativeParameterBindingKey
      ? {
          nativeParameter: input.nativeParameter,
          nativeParameterBindingKey: input.nativeParameterBindingKey,
        }
      : {}),
    reasoningEffort: input.reasoningEffort,
    mode: input.mode,
    ...(attachments.length > 0 && input.attachmentBatchId ? { attachmentBatchId: input.attachmentBatchId } : {}),
    ...(input.references && input.references.length > 0 ? { references: [...input.references] } : {}),
  }
}

type AgentChatQueuedRunPromptInput = Omit<Parameters<typeof buildAgentChatQueuedPromptDraft>[0], "modelId" | "modelChoice"> & (
  { modelId: string; modelChoice?: StudioChatPromptDraft["modelChoice"] } | { modelId?: never; modelChoice: CodevalancheAgentDefaultChoice }
)

function buildAgentChatQueuedRunPromptDraft(input: AgentChatQueuedRunPromptInput): StudioChatRunPromptDraft {
  const modelChoice = readCodevalancheAgentDefaultRunSelection(input)
  if (!modelChoice) {
    if (typeof input.modelId !== "string" || isCodevalancheAgentDefaultRunChoice(input.modelChoice)) throw new StudioContainerError("invalid_model_choice")
    return buildAgentChatQueuedPromptDraft({ ...input, modelId: input.modelId, modelChoice: input.modelChoice })
  }
  const attachments = input.attachments || []
  return { id: input.id, conversationId: input.conversationId, body: input.body, createdAt: input.createdAt,
    workspaceRevision: input.workspaceRevision, attachments, modelChoice: structuredClone(modelChoice),
    reasoningEffort: input.reasoningEffort, mode: input.mode,
    ...(input.nativeParameter && input.nativeParameterBindingKey ? { nativeParameter: structuredClone(input.nativeParameter), nativeParameterBindingKey: input.nativeParameterBindingKey } : {}),
    ...(attachments.length && input.attachmentBatchId ? { attachmentBatchId: input.attachmentBatchId } : {}),
    ...(input.references?.length ? { references: [...input.references] } : {}) }
}

export function buildAgentChatQueuedRunPromptDraftWithPermission(input: AgentChatQueuedRunPromptInput & {
  nativePermission: NonNullable<StudioChatPromptDraft["nativePermission"]> | null
}): StudioChatRunPromptDraft {
  return { ...buildAgentChatQueuedRunPromptDraft(input), queuePayloadVersion: 2,
    nativePermission: input.nativePermission === null ? null : structuredClone(input.nativePermission) }
}

export function removeAgentChatQueuedPrompt(
  current: readonly StudioChatRunPromptDraft[],
  promptId: string,
): StudioChatRunPromptDraft[] {
  return current.filter((prompt) => prompt.id !== promptId)
}

export function selectAgentChatQueuedPrompt(
  current: readonly StudioChatRunPromptDraft[],
  promptId: string,
): { queuedPrompt: StudioChatRunPromptDraft; nextPrompts: StudioChatRunPromptDraft[] } | null {
  const queuedPrompt = current.find((prompt) => prompt.id === promptId)
  if (!queuedPrompt) return null
  return {
    queuedPrompt,
    nextPrompts: removeAgentChatQueuedPrompt(current, promptId),
  }
}

function moveAgentChatQueuedPrompt(
  current: readonly StudioChatRunPromptDraft[],
  promptId: string,
  direction: AgentChatQueuedPromptMoveDirection,
): StudioChatRunPromptDraft[] | null {
  const index = current.findIndex((prompt) => prompt.id === promptId)
  if (index < 0) return null
  const nextIndex = direction === "up" ? index - 1 : index + 1
  if (nextIndex < 0 || nextIndex >= current.length) return null
  const nextPrompts = current.slice()
  const [prompt] = nextPrompts.splice(index, 1)
  if (!prompt) return null
  nextPrompts.splice(nextIndex, 0, prompt)
  return nextPrompts
}

function moveAgentChatQueuedPromptToIndex(
  current: readonly StudioChatRunPromptDraft[],
  promptId: string,
  targetIndex: number,
): StudioChatRunPromptDraft[] | null {
  const index = current.findIndex((prompt) => prompt.id === promptId)
  if (index < 0) return null
  const boundedTargetIndex = Math.max(0, Math.min(current.length - 1, Math.trunc(targetIndex)))
  if (index === boundedTargetIndex) return null
  const nextPrompts = current.slice()
  const [prompt] = nextPrompts.splice(index, 1)
  if (!prompt) return null
  nextPrompts.splice(boundedTargetIndex, 0, prompt)
  return nextPrompts
}

/**
 * A row the client must not reorder, remove or count as waiting: claimed by a
 * send (`sending`) or bound to the live run (`sent`). It stays listed for the
 * whole run so it never vanishes and comes back on its own.
 */
export function isAgentChatHeldQueuedPrompt(prompt: Pick<StudioChatRunPromptDraft, "queueDelivery">): boolean {
  const state = prompt.queueDelivery?.state
  return state === "sending" || state === "sent"
}

export type AgentChatQueuedPromptMoveAmongPending = {
  nextPrompts: StudioChatRunPromptDraft[]
  /** The row's new position among the rows still waiting: what the server's `move` indexes. */
  pendingTargetIndex: number
}

/**
 * Reorder among the rows still waiting. The panel's grips and drop targets
 * index the waiting rows and the server's `move` indexes its pending
 * subsequence, while the local list carries the held Sending / Sent row first
 * for the whole run: an index computed over the full list is off by one
 * whenever the run started from the queue (the common case), so "up" on the
 * second waiting row sent a no-op and "down" on the first sent it to the end.
 * Held rows keep their slots; only the waiting rows change places.
 */
export function moveAgentChatQueuedPromptAmongPending(
  current: readonly StudioChatRunPromptDraft[],
  promptId: string,
  directionOrIndex: AgentChatQueuedPromptMoveDirection | number,
): AgentChatQueuedPromptMoveAmongPending | null {
  // Unresolved steers remain visible for explicit resend/discard, but are
  // reservations rather than pending rows in the server's move operation.
  const isPending = (prompt: StudioChatRunPromptDraft) => !isAgentChatHeldQueuedPrompt(prompt)
    && prompt.queueDelivery?.state !== "delivery_unknown"
  const moving = current.find((prompt) => prompt.id === promptId)
  if (!moving || !isPending(moving)) return null
  const pending = current.filter(isPending)
  const nextPending = typeof directionOrIndex === "number"
    ? moveAgentChatQueuedPromptToIndex(pending, promptId, directionOrIndex)
    : moveAgentChatQueuedPrompt(pending, promptId, directionOrIndex)
  if (!nextPending) return null
  const nextPrompts: StudioChatRunPromptDraft[] = []
  let cursor = 0
  for (const prompt of current) {
    if (!isPending(prompt)) {
      nextPrompts.push(prompt)
      continue
    }
    const reordered = nextPending[cursor]
    cursor += 1
    if (!reordered) return null
    nextPrompts.push(reordered)
  }
  return {
    nextPrompts,
    pendingTargetIndex: nextPending.findIndex((prompt) => prompt.id === promptId),
  }
}

/** Explicit opt-in for the versioned durable capture contract. No current UI defaults. */
export function buildAgentChatQueuedPromptDraftWithPermission(input: Parameters<typeof buildAgentChatQueuedPromptDraft>[0] & {
  nativePermission: NonNullable<StudioChatPromptDraft["nativePermission"]> | null
}): Omit<StudioChatPromptDraft, "nativePermission"> & {
  queuePayloadVersion: 2
  nativePermission: NonNullable<StudioChatPromptDraft["nativePermission"]> | null
} {
  return {
    ...buildAgentChatQueuedPromptDraft(input),
    queuePayloadVersion: 2,
    nativePermission: input.nativePermission === null ? null : {
      ...input.nativePermission,
      native: { ...input.nativePermission.native },
    } as NonNullable<StudioChatPromptDraft["nativePermission"]>,
  }
}
