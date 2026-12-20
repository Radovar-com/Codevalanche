/** Server/native delivery receipt stored beside the already ratified run engine
 * binding. No transcript, credentials, paths, or arbitrary payload may ride it. */
export const CONVERSATION_HANDOFF_MAX_COVERED_MESSAGE_IDS = 16_384
export type ConversationHandoffDelivery = {
  /** SHA-256 key of the opaque native ID; never an IPC/resume ID or a path. */
  readonly nativeSessionId: string
  readonly through: { createdAt: string; id: string } | null
} & ({ readonly format: "codevalanche.conversation_handoff_delivery.v1" }
  | { readonly format: "codevalanche.conversation_handoff_delivery.v2"; readonly coveredMessageIds: readonly string[] })
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const bounded = (value: unknown, max: number) => typeof value === "string" && value.length > 0 && value.length <= max
  && [...value].every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127)
export function normalizeCodevalancheConversationHandoffDelivery(value: unknown): ConversationHandoffDelivery | null {
  if (!record(value)) return null
  const v2 = value.format === "codevalanche.conversation_handoff_delivery.v2"
  if (Object.keys(value).sort().join(",") !== (v2 ? "coveredMessageIds,format,nativeSessionId,through" : "format,nativeSessionId,through")
    || (!v2 && value.format !== "codevalanche.conversation_handoff_delivery.v1")
    || typeof value.nativeSessionId !== "string" || !/^[a-f0-9]{64}$/u.test(value.nativeSessionId)) return null
  if (v2 && (!Array.isArray(value.coveredMessageIds) || value.coveredMessageIds.length > CONVERSATION_HANDOFF_MAX_COVERED_MESSAGE_IDS
    || !value.coveredMessageIds.every(id => bounded(id, 160))
    || new Set(value.coveredMessageIds).size !== value.coveredMessageIds.length)) return null
  const through = value.through
  if (through !== null && (!record(through) || Object.keys(through).sort().join(",") !== "createdAt,id"
    || !bounded(through.id, 160) || typeof through.createdAt !== "string"
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(through.createdAt) || !Number.isFinite(Date.parse(through.createdAt)))) return null
  return value as unknown as ConversationHandoffDelivery
}
