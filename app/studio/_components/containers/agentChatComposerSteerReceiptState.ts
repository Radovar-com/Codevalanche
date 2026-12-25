import type { AgentChatHarnessTelemetry } from "../../../../lib/agent/codevalancheChatLiveState.ts"
import type { CodevalancheStudioComposerSteerStatus } from "../codevalancheStudioComposerFollowUpNoticeModel.ts"

type AgentChatComposerSteerAttemptStatus = CodevalancheStudioComposerSteerStatus & {
  state: "sending" | "unconfirmed"
}
export type AgentChatComposerSteerAttemptsByConversation = ReadonlyMap<
  string,
  readonly AgentChatComposerSteerAttemptStatus[]
>

const EMPTY_ATTEMPTS: readonly AgentChatComposerSteerAttemptStatus[] = Object.freeze([])

function sameMessage(
  left: Pick<CodevalancheStudioComposerSteerStatus, "runId" | "messageId">,
  right: Pick<CodevalancheStudioComposerSteerStatus, "runId" | "messageId">,
): boolean {
  return left.runId === right.runId && left.messageId === right.messageId
}

export function readAgentChatComposerSteerReceiptsForConversation(
  attemptsByConversation: AgentChatComposerSteerAttemptsByConversation,
  conversationKey: string,
  nativeSteers: Readonly<AgentChatHarnessTelemetry["steers"]> = [],
): readonly CodevalancheStudioComposerSteerStatus[] {
  const localAttempts = attemptsByConversation.get(conversationKey) ?? EMPTY_ATTEMPTS
  if (nativeSteers.length === 0) return localAttempts
  return [
    ...nativeSteers.map(({ runId, messageId, state, sameTurn }) => ({ conversationKey, runId, messageId, state, sameTurn })),
    ...localAttempts.filter((attempt) => !nativeSteers.some((receipt) => sameMessage(receipt, attempt))),
  ]
}

/** The tab owns only pending and indeterminate delivery attempts. */
export function settleAgentChatComposerLocalSteerAttempt(
  current: AgentChatComposerSteerAttemptsByConversation,
  conversationKey: string,
  target: { readonly runId: string; readonly messageId: string },
  next: { readonly state: AgentChatComposerSteerAttemptStatus["state"]; readonly retry?: () => void; readonly discard?: () => void } | null,
): AgentChatComposerSteerAttemptsByConversation {
  if (!conversationKey) return current
  const existing = current.get(conversationKey) ?? EMPTY_ATTEMPTS
  const index = existing.findIndex((attempt) => sameMessage(attempt, target))
  if (index < 0 && next === null) return current
  const attempts = [...existing]
  if (next === null) attempts.splice(index, 1)
  else {
    const attempt = { conversationKey, runId: target.runId, messageId: target.messageId, sameTurn: null, ...next }
    attempts.splice(index < 0 ? attempts.length : index, index < 0 ? 0 : 1, attempt)
  }
  const map = new Map(current)
  if (attempts.length) map.set(conversationKey, attempts)
  else map.delete(conversationKey)
  return map
}
