import { normalizeCodevalancheConversationHandoffDelivery } from "./codevalancheConversationHandoffDelivery.ts"

/** Same persisted evidence at the desktop boundary and at the Studio edit affordance.
 * A client's check never supplies the launch arguments. The engine resolves them again. */
type AnchorEvidence = {
  readonly toolCalls: readonly { readonly capabilityId: string; readonly output?: unknown }[]
  readonly evidence: readonly { readonly kind: string; readonly content: string }[]
}

/**
 * Claude Code's anchor: the run's session KEY and its last main-chain answer
 * entry. A subagent's frames (`parent_tool_use_id`) live in their own chain and
 * a `<synthetic>` notice is no model answer, so neither is an anchor.
 */
export function readCodevalancheClaudeNativeForkAnchor(run: AnchorEvidence) {
  let sessionKey: string | null = null
  let resumeAtEntryId: string | null = null
  for (const item of run.evidence) {
    if (item.kind === "artifact") {
      sessionKey ??= normalizeCodevalancheConversationHandoffDelivery(readJson(item.content))?.nativeSessionId ?? null
      continue
    }
    if (item.kind !== "stream_json") continue
    const frame = readJson(item.content)
    if (!frame || (frame.parent_tool_use_id !== null && frame.parent_tool_use_id !== undefined)) continue
    if (frame.type === "system" && frame.subtype === "init" && typeof frame.codevalanche_session_fingerprint === "string" && /^[a-f0-9]{64}$/u.test(frame.codevalanche_session_fingerprint)) {
      sessionKey = frame.codevalanche_session_fingerprint
    }
    const message = isRecord(frame.message) ? frame.message : null
    if (frame.type === "assistant" && message?.model !== "<synthetic>" && isChainEntryId(frame.uuid)) resumeAtEntryId = frame.uuid
  }
  for (const call of run.toolCalls) {
    sessionKey ??= normalizeCodevalancheConversationHandoffDelivery((call.output as { conversationHandoffDelivery?: unknown } | undefined)?.conversationHandoffDelivery)?.nativeSessionId ?? null
  }
  return sessionKey && resumeAtEntryId ? { sessionKey, resumeAtEntryId } : null
}

/** Codex's anchor: the run's own thread and the last turn it completed on it. */
export function readCodevalancheCodexNativeForkAnchor(run: AnchorEvidence) {
  const threadId = [...run.toolCalls].reverse().map((call) => {
    const codex = (call.output as { codex?: { threadId?: unknown } } | undefined)?.codex
    return call.capabilityId === "external_agent.run" && typeof codex?.threadId === "string" ? codex.threadId.trim() : ""
  }).find(Boolean)
  if (!threadId) return null
  let lastTurnId: string | null = null
  for (const item of run.evidence) {
    if (item.kind !== "stream_json") continue
    const event = readJson(item.content)
    const raw = event && isRecord(event.raw) ? event.raw : null
    if (event?.eventType !== "turn/completed" || !raw || !isRecord(raw.turn)) continue
    if (typeof raw.threadId === "string" && raw.threadId !== threadId) continue
    if (typeof raw.turn.id === "string" && raw.turn.id.trim()) lastTurnId = raw.turn.id.trim()
  }
  return lastTurnId ? { threadId, lastTurnId } : null
}

function isChainEntryId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)
}

function readJson(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}
