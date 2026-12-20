import type { SteerClientDraft } from "@/lib/agent/codevalancheSteerClientOutboxContract"

/** UI correlation only. The client outbox and server validate acceptance. */
export function captureAgentChatSteerClientDraft(input: SteerClientDraft): SteerClientDraft {
  return Object.freeze({
    identity: Object.freeze({ ...input.identity }),
    draftRevision: input.draftRevision,
    message: input.message,
    // Supplied by Sol1's shared encoder; the UI creates no competing digest.
    bodyIdentity: input.bodyIdentity,
    materials: structuredClone(input.materials),
    attachmentSnapshot: structuredClone(input.attachmentSnapshot),
  })
}
