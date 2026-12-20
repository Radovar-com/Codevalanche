/**
 * THE IDEMPOTENCY KEYS A PROMPT-QUEUE INTENT IS SENT UNDER — ONE DEFINITION.
 *
 * The ledger binds a replay to its key AND to the logical request
 * (`hashIntentFingerprint`), so two callers that settle the SAME claim for the
 * SAME reason under the SAME key are one request: the second one replays the
 * first one's recorded outcome instead of being refused or applying twice.
 *
 * That is what lets the server settle a queued run's claim at the run's own
 * terminal boundary while a Studio that happens to be watching settles it too:
 * both compute this key, so whichever arrives second is told "done", never
 * "that claim is not yours" (lane L2-A, item 7). The Studio's copy of these
 * functions used to be private to the renderer module; the server could not
 * compute the same key without importing a React module.
 *
 * Pure and dependency-free on purpose: it is loaded by the renderer and by the
 * server alike.
 */

/** A short, stable digest of the key material (FNV-1a plus the length). */
export function hashWorkspacePromptQueueKeyMaterial(value: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, "0") + value.length.toString(16)
}

/**
 * The separator between the parts of the key material. U+0001 is what the
 * Studio has always hashed (it was a literal control character in the source),
 * so every key a ledger has already recorded keeps matching.
 */
const WORKSPACE_PROMPT_QUEUE_KEY_MATERIAL_SEPARATOR = "\u0001"

// Stable per logical action so a timeout/crash retry replays as the SAME
// request server-side instead of appending twice.
export function buildWorkspacePromptQueueIntentIdempotencyKey(
  kind: string,
  workspaceId: string,
  conversationId: string,
  subject: string,
): string {
  const material = [workspaceId, conversationId, subject].join(WORKSPACE_PROMPT_QUEUE_KEY_MATERIAL_SEPARATOR)
  return `pqi_${kind}_${hashWorkspacePromptQueueKeyMaterial(material)}`
}

/** The key a claim is settled under, by whoever settles it. */
export function buildWorkspacePromptQueueClaimSettlementIdempotencyKey(input: {
  kind: "complete_claim" | "release_claim"
  workspaceId: string
  conversationId: string
  rowId: string
  claimId: string
}): string {
  return buildWorkspacePromptQueueIntentIdempotencyKey(
    input.kind,
    input.workspaceId,
    input.conversationId,
    `${input.rowId}:${input.claimId}`,
  )
}
