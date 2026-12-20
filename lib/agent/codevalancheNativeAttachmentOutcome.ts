/**
 * What a COMPLETED native turn says about the files it was given.
 *
 * `delivered` -- the harness echoed every attachment back in the turn's own
 * input. `unconfirmed` -- the turn completed, but its echo never named them.
 *
 * WHY "UNCONFIRMED" IS A NOTICE AND NOT A FAILURE. Codevalanche is a front end
 * over the native harness. A Codex turn that completed after 26 minutes and 68
 * steps used to be reported as "The run failed:
 * codex_cli_attachment_acknowledgement_missing" because Codevalanche's own
 * delivery check could not find the file in the echo (owner, 7 Oct 2026). The
 * harness's answer and status are the truth; the gap in OUR proof is recorded
 * beside them, visibly, and the person decides.
 *
 * Pure: read by the provider that writes the record, by the run timeline and by
 * the transcript, none of which may import the localization layer.
 */
export const CODEVALANCHE_NATIVE_ATTACHMENTS_DELIVERED_FORMAT = "codevalanche.native_attachments.delivered.v1"
export const CODEVALANCHE_NATIVE_ATTACHMENTS_UNCONFIRMED_FORMAT = "codevalanche.native_attachments.unconfirmed.v1"

export type CodevalancheNativeAttachmentsOutcomeFormat =
  | typeof CODEVALANCHE_NATIVE_ATTACHMENTS_DELIVERED_FORMAT
  | typeof CODEVALANCHE_NATIVE_ATTACHMENTS_UNCONFIRMED_FORMAT

/** The format recorded in one evidence `content`, or null for anything else. */
export function readCodevalancheNativeAttachmentsOutcomeFormat(content: unknown): CodevalancheNativeAttachmentsOutcomeFormat | null {
  if (typeof content !== "string" || !content.includes("native_attachments")) return null
  try {
    const parsed = JSON.parse(content) as { format?: unknown }
    return parsed.format === CODEVALANCHE_NATIVE_ATTACHMENTS_DELIVERED_FORMAT
      || parsed.format === CODEVALANCHE_NATIVE_ATTACHMENTS_UNCONFIRMED_FORMAT
      ? parsed.format
      : null
  } catch {
    return null
  }
}

/** The wire shape is only a refresh signal. Native history verifies the proof. */
export function isCodevalancheDeliveredAttachmentCheckpoint(
  content: string,
  scope: { runId: string; workspaceId: string; conversationId: string; toolCallId: string },
): boolean {
  const format = "codevalanche.attachment_manifest_checkpoint.v1"
  if (!content.includes(format)) return false
  try {
    const value = JSON.parse(content) as {
      checkpoint?: {
        format?: unknown; phase?: unknown; deliveryEvidenceDigest?: unknown
        snapshot?: { scope?: { runId?: unknown; workspaceId?: unknown; conversationId?: unknown; messageId?: unknown } }
      }
      proof?: { algorithm?: unknown; keyId?: unknown; logId?: unknown; mac?: unknown }
    } | null
    const checkpoint = value?.checkpoint
    const bound = checkpoint?.snapshot?.scope
    const proof = value?.proof
    return checkpoint?.format === format && checkpoint.phase === "delivered"
      && bound?.runId === scope.runId && bound.workspaceId === scope.workspaceId
      && bound.conversationId === scope.conversationId && bound.messageId === scope.toolCallId
      && typeof checkpoint.deliveryEvidenceDigest === "string" && /^[0-9a-f]{64}$/u.test(checkpoint.deliveryEvidenceDigest)
      && proof?.algorithm === "hmac-sha256" && typeof proof.keyId === "string" && typeof proof.logId === "string"
      && typeof proof.mac === "string" && /^[0-9a-f]{64}$/u.test(proof.mac)
  } catch {
    return false
  }
}

