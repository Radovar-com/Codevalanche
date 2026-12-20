import { z } from "zod"
import fs from "node:fs/promises"
import { observeAutomationEvidence, resolveRetiredAutomationEvidenceDiagnostics } from "./codevalancheDesktopAutomationEvidenceDiagnostics.ts"
import { withAutomationWorkspaceBarrier } from "./automations/server/index.ts"
import { writeJsonFileAtomic } from "../codevalanche/workspace/workspaceAtomicWrite.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "../codevalanche/workspace/workspaceInternalMetadataPath.ts"
import { CodevalancheDesktopAutomationDeliveryClientError, type CodevalancheDesktopAutomationNativeRunReferencesReader } from "./codevalancheDesktopAutomationDeliveryClient.ts"
import { createBoundedJsonLedger } from "../codevalanche/workspace/workspaceLedger.ts"
import { readCodevalancheDesktopAutomationNativeDeliveryPair, type CodevalancheDesktopAutomationDeliveryLease, type CodevalancheDesktopAutomationDeliveryProjectionEvent } from "./codevalancheDesktopAutomationDeliveryContract.ts"
import type { CodevalancheDesktopAutomationRun } from "./codevalancheDesktopAutomationTypes.ts"

/**
 * A run whose effects are finished: it succeeded, found nothing, or left a
 * proposal waiting for review. Repeating any of them would repeat its effects.
 */
export function isCodevalancheDesktopAutomationSettledOutcome(outcome: CodevalancheDesktopAutomationRun["outcome"] | undefined): boolean {
  return outcome === "success" || outcome === "no_findings" || outcome === "waiting_review"
}

/** Durable terminal proof, independent of the 120-row presentation history. */
export function createCodevalancheDesktopAutomationSuccessEvidence(schema: z.ZodType<CodevalancheDesktopAutomationRun>) {
  // Native bounds: 1024 retry sources, 256 outbox leases with two run
  // identities each, and one active lease with two identities. Never evict
  // unresolved proof. Ordinary success removes its proof after native ack.
  const ledger = createBoundedJsonLedger<CodevalancheDesktopAutomationRun>({
    relativePath: "automations/native-success-evidence.json",
    entrySchema: schema,
    document: { schema: z.array(schema), getEntries: entries => entries, build: input => input.entries },
    max: 1024 + 2 * 256 + 2,
    dedupKey: (run) => run.runId,
    retainEntries: (entries, max) => {
      if (entries.length > max) throw new Error("codevalanche_desktop_automation_success_evidence_capacity_exhausted")
      return entries
    },
  })
  const operations = {
    async record(input: { workspaceRoot: string; run: CodevalancheDesktopAutomationRun; lease: CodevalancheDesktopAutomationDeliveryLease }) {
      if (!isCodevalancheDesktopAutomationSettledOutcome(input.run.outcome)) return
      await ledger.append({ workspaceRoot: input.workspaceRoot, entry: {
        ...input.run,
        nativeAuthority: { authorityId: input.lease.authorityId },
        nativeDelivery: { deliveryId: input.lease.deliveryId },
        nativeRoot: { rootOccurrenceId: input.lease.rootOccurrenceId },
      } })
    },
    async get(input: { workspaceRoot: string; runId: string; automationId?: string }) {
      return (await ledger.read({ workspaceRoot: input.workspaceRoot })).find((run) => run.runId === input.runId) ?? null
    },
    async completedChain(input: { workspaceRoot: string; automationId: string; sourceRunId: string; beforeAttempt: number; excludeRunId: string }) {
      return (await ledger.read({ workspaceRoot: input.workspaceRoot })).find((run) =>
        run.automationId === input.automationId && run.runId !== input.excludeRunId
        && isCodevalancheDesktopAutomationSettledOutcome(run.outcome)
        && (run.runId === input.sourceRunId || ((run.rootRunId === input.sourceRunId || run.retryOfRunId === input.sourceRunId)
          && (run.attempt ?? 1) < input.beforeAttempt))) ?? null
    },
    async forgetChain(input: { workspaceRoot: string; sourceRunId: string; automationId: string; readReferences?: CodevalancheDesktopAutomationNativeRunReferencesReader }) {
      await removeUnreferenced(input, (await ledger.read(input)).filter(run => run.automationId === input.automationId
        && (run.runId === input.sourceRunId || run.rootRunId === input.sourceRunId || run.retryOfRunId === input.sourceRunId)))
    },
    async forget(input: { workspaceRoot: string; runId: string; readReferences?: CodevalancheDesktopAutomationNativeRunReferencesReader }) {
      await removeUnreferenced(input, (await ledger.read(input)).filter(run => run.runId === input.runId))
    },
    async retire(input: { workspaceRoot: string; projection: CodevalancheDesktopAutomationDeliveryProjectionEvent; readReferences?: CodevalancheDesktopAutomationNativeRunReferencesReader }) {
      const runId = input.projection.runId
      if (runId === null) return
      const entries = await ledger.read({ workspaceRoot: input.workspaceRoot })
      const proof = entries.find((run) => (run.runId === runId || run.rootRunId === runId || run.retryOfRunId === runId)
        && run.nativeAuthority?.authorityId === input.projection.authorityId)
      if (!proof || proof.nativeAuthority?.authorityId !== input.projection.authorityId) return
      const closed = input.projection.kind === "retry_expired"
        || (input.projection.kind === "delivery_terminal"
          && isCodevalancheDesktopAutomationSettledOutcome(input.projection.outcome))
      // Retry eligibility and Manual attempt numbering belong to Rust.
      if (closed) await removeUnreferenced(input, entries.filter(run => run.nativeAuthority?.authorityId === input.projection.authorityId
        && (run.runId === runId || (input.projection.kind === "retry_expired" && (run.rootRunId === runId || run.retryOfRunId === runId)))))
    },
  }
  const automationId = (authorityId: string) => authorityId.split(":").at(-1)
  const pendingPath = (workspaceRoot: string) => resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, "automations/native-evidence-maintenance.json")
  const hasPendingMaintenance = (workspaceRoot: string) => fs.access(pendingPath(workspaceRoot)).then(() => true, () => false)
  async function keepReferenced(entries: CodevalancheDesktopAutomationRun[], readReferences?: CodevalancheDesktopAutomationNativeRunReferencesReader) {
    const referenced = new Map<string, Set<string>>()
    for (const authorityId of new Set(entries.map(run => run.nativeAuthority?.authorityId).filter((id): id is string => Boolean(id)))) {
      if (!readReferences) throw new CodevalancheDesktopAutomationDeliveryClientError("unavailable", "run_references_unavailable")
      const candidates = [...new Set(entries.filter(run => run.nativeAuthority?.authorityId === authorityId)
        .flatMap(run => [run.runId, run.rootRunId, run.retryOfRunId].filter((id): id is string => Boolean(id))))]
      const keep = new Set<string>()
      let verifiedEpoch: string | null = null
      for (let offset = 0; offset < candidates.length; offset += 256) {
        const batch = candidates.slice(offset, offset + 256)
        const result = await readReferences({ authorityId, runIds: batch })
        if (result.authorityId !== authorityId || result.referencedRunIds.some(id => !batch.includes(id))) {
          throw new CodevalancheDesktopAutomationDeliveryClientError("unavailable", "run_references_identity_mismatch")
        }
        // Every witness must come from the store that answers. In that store an
        // absent authority was retired (#101): nothing of it can run again, so
        // nothing of it is kept. Another store (reset, other profile) proves nothing.
        if ((verifiedEpoch !== null && verifiedEpoch !== result.stateEpoch)
          || entries.filter(run => run.nativeAuthority?.authorityId === authorityId).some(run =>
            !run.nativeDelivery || readCodevalancheDesktopAutomationNativeDeliveryPair(run.nativeDelivery.deliveryId, run.runId)?.epoch !== result.stateEpoch)) {
          throw new Error("codevalanche_desktop_automation_success_evidence_store_unconfirmed")
        }
        verifiedEpoch = result.stateEpoch
        if (result.authorityPresent) result.referencedRunIds.forEach(id => keep.add(id))
      }
      referenced.set(authorityId, keep)
    }
    return entries.filter(run => !run.nativeAuthority || [run.runId, run.rootRunId, run.retryOfRunId]
      .some(id => id && referenced.get(run.nativeAuthority!.authorityId)?.has(id)))
  }
  async function removeUnreferenced(input: { workspaceRoot: string; readReferences?: CodevalancheDesktopAutomationNativeRunReferencesReader }, candidates: CodevalancheDesktopAutomationRun[]) {
    const kept = new Set((await keepReferenced(candidates, input.readReferences)).map(run => run.runId))
    const retired = candidates.filter(run => !kept.has(run.runId))
    if (!retired.length) return
    const remove = new Set(retired.map(run => run.runId))
    await ledger.update({ ...input, updater: entries => entries.filter(run => !remove.has(run.runId)) })
    resolveRetiredAutomationEvidenceDiagnostics(input.workspaceRoot, retired)
  }
  async function reconcile(input: { workspaceRoot: string; readReferences?: CodevalancheDesktopAutomationNativeRunReferencesReader; force?: boolean }): Promise<number> {
    if (!input.force && !(await hasPendingMaintenance(input.workspaceRoot))) return 0
    return observeAutomationEvidence(input, "cleanup", null, () => withAutomationWorkspaceBarrier(input.workspaceRoot, async () => {
      if (await hasPendingMaintenance(input.workspaceRoot)) {
        z.object({ version: z.literal(1) }).strict().parse(JSON.parse(await fs.readFile(pendingPath(input.workspaceRoot), "utf8")))
      }
      const entries = await ledger.read(input)
      const retained = await keepReferenced(entries, input.readReferences)
      if (retained.length !== entries.length) {
        await ledger.replaceAll({ ...input, entries: retained })
        const keptRunIds = new Set(retained.map(run => run.runId))
        resolveRetiredAutomationEvidenceDiagnostics(input.workspaceRoot, entries.filter(run => !keptRunIds.has(run.runId)))
      }
      await fs.unlink(pendingPath(input.workspaceRoot)).catch(error => { if (error.code !== "ENOENT") throw error })
      return entries.length - retained.length
    }))
  }
  return {
    record: (input: Parameters<typeof operations.record>[0] & { readReferences?: CodevalancheDesktopAutomationNativeRunReferencesReader }) => !isCodevalancheDesktopAutomationSettledOutcome(input.run.outcome)
      ? Promise.resolve() : observeAutomationEvidence({ ...input, automationId: input.run.automationId }, "record", input.run.runId, () => withAutomationWorkspaceBarrier(input.workspaceRoot, async () => {
        try { await operations.record(input) } catch (error) {
          if (!(error instanceof Error) || error.message !== "codevalanche_desktop_automation_success_evidence_capacity_exhausted" || !input.readReferences) throw error
          await reconcile({ ...input, force: true })
          await operations.record(input)
        }
      })),
    get: (input: Parameters<typeof operations.get>[0]) => observeAutomationEvidence(input, "read", input.runId, () => operations.get(input)),
    completedChain: (input: Parameters<typeof operations.completedChain>[0]) => observeAutomationEvidence(input, "read", input.sourceRunId, () => operations.completedChain(input)),
    forgetChain: (input: Parameters<typeof operations.forgetChain>[0]) => observeAutomationEvidence(input, "cleanup", input.sourceRunId, () => withAutomationWorkspaceBarrier(input.workspaceRoot, () => operations.forgetChain(input))),
    forget: (input: Parameters<typeof operations.forget>[0]) => observeAutomationEvidence(input, "cleanup", input.runId, () => withAutomationWorkspaceBarrier(input.workspaceRoot, () => operations.forget(input))),
    retire: (input: Parameters<typeof operations.retire>[0]) => observeAutomationEvidence({ ...input, automationId: automationId(input.projection.authorityId) }, "cleanup", input.projection.runId, () => withAutomationWorkspaceBarrier(input.workspaceRoot, () => operations.retire(input))),
    reconcile,
    async ackAndRetire(input: Parameters<typeof operations.retire>[0] & { ack: () => Promise<unknown> }) {
      if (input.projection.kind !== "retry_expired" && input.projection.kind !== "delivery_terminal") { await input.ack(); return }
      let acknowledged = false
      try {
        await observeAutomationEvidence({ ...input, automationId: automationId(input.projection.authorityId) }, "cleanup", input.projection.runId,
          () => withAutomationWorkspaceBarrier(input.workspaceRoot, async () => {
            const newlyPending = !(await hasPendingMaintenance(input.workspaceRoot))
            if (newlyPending) await writeJsonFileAtomic(pendingPath(input.workspaceRoot), { version: 1 })
            await input.ack()
            acknowledged = true
            await operations.retire(input)
            if (newlyPending && (await ledger.read(input)).length === 0) await fs.unlink(pendingPath(input.workspaceRoot))
          }))
      } catch (error) { if (!acknowledged) throw error }
    },
  }
}
