import type { createSteerClientOutbox } from "@/lib/agent/codevalancheSteerClientOutbox"
import type { SteerClientDraft, SteerClientResult } from "@/lib/agent/codevalancheSteerClientOutboxContract"
import { classifyCodevalancheComposerSteerDelivery, type CodevalancheComposerSteerDelivery } from "@/lib/ai/codevalancheComposerFollowUpContract"
import { captureAgentChatSteerClientDraft } from "./agentChatSteerClientDraft"

type Outbox = ReturnType<typeof createSteerClientOutbox>
type Accepted = Extract<SteerClientResult, { kind: "accepted" }>

/** Projection dedup is UI-only; every result still needs the outbox's live
 * validation. Neither this set nor a stored receipt can authorize acceptance. */
export function createAgentChatSteerOutboxActions(input: {
  outbox: Pick<Outbox, "enqueue" | "deliver" | "reconcile" | "canAdopt" | "consume">
  projectAccepted: (draft: SteerClientDraft, result: Accepted) => void
}) {
  const projected = new Set<string>()
  async function publish(result: SteerClientResult, ticket: SteerClientDraft): Promise<CodevalancheComposerSteerDelivery> {
    if (result.kind === "refused") return classifyCodevalancheComposerSteerDelivery({
      responseOk: false, status: 409,
      error: result.reason.startsWith("steer_") ? result.reason : `steer_${result.reason}`,
    })
    // B4: a record the outbox itself marked `withdrawn` was fenced BEFORE its
    // send (the run, account or model stopped being current while it was
    // prepared): it never left this tab, so it is a definite non-delivery and
    // goes to the queue like a refusal. RETIRED HERE: "indeterminate" for it,
    // which kept the words as "unconfirmed" forever after a model switch. A
    // reconcile that merely cannot look a record up keeps its own phase and
    // stays indeterminate.
    if (result.kind === "withdrawn" && result.record.phase === "withdrawn") return "refused"
    if (result.kind !== "accepted") return "indeterminate"
    if (!input.outbox.canAdopt(result, ticket)) return "delivered"
    const key = JSON.stringify([result.record.key, result.record.bodyIdentity, result.record.draftRevision])
    if (!projected.has(key)) {
      input.projectAccepted(ticket, result)
      projected.add(key)
    }
    // Acceptance survives a failed local consumed marker. The pre-effect
    // outbox record remains recoverable and reconciliation never re-sends.
    await input.outbox.consume(result, ticket).catch(() => false)
    return "delivered"
  }
  return {
    adopt: publish,
    async submit(draft: SteerClientDraft): Promise<CodevalancheComposerSteerDelivery> {
      try {
        const ticket = captureAgentChatSteerClientDraft(draft)
        const record = await input.outbox.enqueue(ticket)
        const result = await input.outbox.deliver(record.key)
        // The native run may have accepted the message before its HTTP reply
        // was lost. Read that exact receipt once before announcing uncertainty.
        // Reconcile cannot deliver another message or adopt a different run.
        if (result.kind === "unknown" && result.reason === "steer_client_delivery_unknown") {
          return await publish(await input.outbox.reconcile(record.key), ticket)
        }
        return await publish(result, ticket)
      } catch { return "indeterminate" }
    },
    async reconcile(key: string, draft: SteerClientDraft): Promise<CodevalancheComposerSteerDelivery> {
      try {
        const ticket = captureAgentChatSteerClientDraft(draft)
        return await publish(await input.outbox.reconcile(key), ticket)
      } catch { return "indeterminate" }
    },
  }
}
