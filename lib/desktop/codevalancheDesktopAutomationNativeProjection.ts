import type { CodevalancheDesktopAutomationDeliveryLease, CodevalancheDesktopAutomationDeliveryProjectionEvent } from "./codevalancheDesktopAutomationDeliveryContract.ts"
import type { CodevalancheDesktopAutomationRun, CodevalancheDesktopAutomationRunDefinition, CodevalancheDesktopAutomationNativeAuthorityIdentity, CodevalancheDesktopAutomationNativeDeliveryIdentity, CodevalancheDesktopAutomationNativeRootIdentity, CodevalancheDesktopAutomationNativeProjectionIdentity } from "./codevalancheDesktopAutomationTypes.ts"
import type { CodevalancheDesktopAutomationDeliveryProjectionResult } from "./codevalancheDesktopAutomationStore.ts"
import type { createCodevalancheDesktopAutomationSuccessEvidence } from "./codevalancheDesktopAutomationSuccessEvidence.ts"
import type { CodevalancheDesktopAutomationNativeDefinitionReferencesReader } from "./codevalancheDesktopAutomationDeliveryClient.ts"

type Root = { workspaceRoot: string }
type Receipt = { projectionId: string; authorityId: string; deliveryId: string | null; runId: string | null }
export function createNativeDeliveryProjector(deps: {
  getDefinition: (input: Root & { authorityId: string; definitionFingerprint: string; nativeDefinitionReferences?: CodevalancheDesktopAutomationNativeDefinitionReferencesReader }) => Promise<CodevalancheDesktopAutomationRunDefinition | null>
  readReceipts: (input: Root) => Promise<Receipt[]>
  readRuns: (input: Root) => Promise<CodevalancheDesktopAutomationRun[]>
  updateRuns: (input: Root & { updater: (existing: CodevalancheDesktopAutomationRun[]) => CodevalancheDesktopAutomationRun[] }) => Promise<void>
  recordReceipt: (input: Root & { projection: CodevalancheDesktopAutomationDeliveryProjectionEvent }) => Promise<boolean>
  recordOccurrenceNote: (input: Root & { projection: CodevalancheDesktopAutomationDeliveryProjectionEvent }) => Promise<void>
  evidence: ReturnType<typeof createCodevalancheDesktopAutomationSuccessEvidence>
}) {
  const getCodevalancheDesktopAutomationNativeDefinition = deps.getDefinition
  const automationNativeProjectionReceiptsLedger = { read: deps.readReceipts }
  const automationRunsLedger = { read: deps.readRuns }
  const updateAutomationRunsLedger = deps.updateRuns
  const recordCodevalancheDesktopAutomationNativeProjectionReceipt = deps.recordReceipt
  return async function projectNativeDeliveryEvent(input: {
  readonly workspaceRoot: string
  readonly projection: CodevalancheDesktopAutomationDeliveryProjectionEvent
  readonly run?: CodevalancheDesktopAutomationRun
  readonly lease?: CodevalancheDesktopAutomationDeliveryLease
  readonly nativeDefinitionReferences?: CodevalancheDesktopAutomationNativeDefinitionReferencesReader
}): Promise<CodevalancheDesktopAutomationDeliveryProjectionResult> {
  type RecoveryLease = CodevalancheDesktopAutomationDeliveryLease & {
    readonly definitionFingerprint: string
    readonly identity: CodevalancheDesktopAutomationDeliveryLease["identity"] & { readonly sourceRunId?: string }
  }
  const eventLease = (input.projection as CodevalancheDesktopAutomationDeliveryProjectionEvent & {
    readonly lease?: RecoveryLease
  }).lease
  const lease = (input.lease as RecoveryLease | undefined) ?? eventLease
  let suppliedRun = input.run
  const evidence = input.projection.kind !== "delivery_claimed" && input.projection.runId !== null
    ? await deps.evidence.get({ workspaceRoot: input.workspaceRoot, runId: input.projection.runId, automationId: input.projection.authorityId.split(":").at(-1) }).catch(() => null) : null
  const terminalEvidence = evidence?.nativeAuthority?.authorityId === input.projection.authorityId
    && (input.projection.deliveryId === null || evidence.nativeDelivery?.deliveryId === input.projection.deliveryId)
    ? evidence : null
  if (!suppliedRun && input.projection.kind !== "delivery_claimed" && terminalEvidence) suppliedRun = terminalEvidence
  if (input.projection.kind === "delivery_claimed" && !suppliedRun) {
    if (!lease) throw new Error("codevalanche_desktop_automation_delivery_projection_claim_lease_required")
    const definition = await getCodevalancheDesktopAutomationNativeDefinition({
      workspaceRoot: input.workspaceRoot,
      authorityId: lease.authorityId,
      definitionFingerprint: lease.definitionFingerprint,
      nativeDefinitionReferences: input.nativeDefinitionReferences,
    })
    if (!definition) throw new Error("codevalanche_desktop_automation_native_definition_unavailable")
    const retrySourceRunId = lease.identity.type === "retry" ? lease.identity.sourceRunId : undefined
    const manualSourceRunId = lease.identity.type === "manual" ? lease.identity.manualOfRunId ?? undefined : undefined
    const retryOfRunId = retrySourceRunId ?? manualSourceRunId
    const triggerFired = lease.deliveryKind === "retry" || retryOfRunId
      ? "retry"
      : lease.deliveryKind === "catch_up"
        ? "catch_up"
        : lease.deliveryKind === "scheduled"
          ? "schedule"
          : "manual"
    suppliedRun = {
      runId: lease.runId,
      automationId: definition.automationId,
      triggerFired,
      startedAt: new Date(lease.claimedAtMs).toISOString(),
      outcome: "running",
      mode: definition.runMode,
      findings: [],
      changedPaths: [],
      ...(lease.identity.type === "schedule"
        ? { scheduledFor: new Date(lease.identity.scheduledForMs).toISOString() }
        : {}),
      definition,
      attempt: lease.identity.type === "retry" ? lease.identity.attempt : 1,
      ...(!retryOfRunId ? { rootRunId: lease.runId } : {}),
      ...(retryOfRunId ? { retryOfRunId } : {}),
      ...(manualSourceRunId ? { manualRetry: true } : {}),
    }
  }
  const durableReceipts = await automationNativeProjectionReceiptsLedger.read({
    workspaceRoot: input.workspaceRoot,
  })
  if (durableReceipts.some(({ projectionId }) => projectionId === input.projection.projectionId)) {
    const runs = await automationRunsLedger.read({ workspaceRoot: input.workspaceRoot })
    const run = runs.find((candidate) =>
      (input.projection.deliveryId !== null
        && candidate.nativeDelivery?.deliveryId === input.projection.deliveryId)
      || (input.projection.runId !== null && candidate.runId === input.projection.runId)) ?? null
    return { applied: false, run }
  }

  // A skip has no delivery/run identity by native contract. Persist its outbox
  // identity, but do not fabricate a run or translate its reason into one of
  // the legacy scheduler's differently-named skip reasons. What the history
  // shows is a separate note with the projection's own slot and reason
  // (H-L6-04), written BEFORE the receipt so a crash between the two replays
  // into the same note instead of acknowledging an event nobody can see.
  if (input.projection.kind === "occurrence_skipped" && !suppliedRun) {
    // Information only: a note that cannot be written (an unreadable notes
    // file) must never hold the native outbox every automation depends on.
    await deps.recordOccurrenceNote({ workspaceRoot: input.workspaceRoot, projection: input.projection }).catch(() => undefined)
    const applied = await recordCodevalancheDesktopAutomationNativeProjectionReceipt({
      workspaceRoot: input.workspaceRoot,
      projection: input.projection,
    })
    return { applied, run: null }
  }

  let result: CodevalancheDesktopAutomationDeliveryProjectionResult = { applied: false, run: null }
  await updateAutomationRunsLedger({
    workspaceRoot: input.workspaceRoot,
    updater: (existing) => {
      const alreadyProjected = existing.find((run) =>
        run.nativeProjections?.some(({ projectionId }) => projectionId === input.projection.projectionId))
      if (alreadyProjected) {
        result = { applied: false, run: alreadyProjected }
        return existing
      }

      if (lease
        && (lease.authorityId !== input.projection.authorityId
          || lease.deliveryId !== input.projection.deliveryId
          || lease.runId !== input.projection.runId)) {
        throw new Error("codevalanche_desktop_automation_delivery_projection_lease_mismatch")
      }

      const byDelivery = input.projection.deliveryId === null
        ? undefined
        : existing.find((run) => run.nativeDelivery?.deliveryId === input.projection.deliveryId)
      const byRunId = input.projection.runId === null
        ? undefined
        : existing.find((run) => run.runId === input.projection.runId)
      if (byDelivery && byRunId && byDelivery.runId !== byRunId.runId) {
        throw new Error("codevalanche_desktop_automation_delivery_projection_identity_conflict")
      }
      const previous = byDelivery ?? byRunId
      const supplied = suppliedRun
      const seed = previous
        ? { ...previous, ...(supplied ?? {}), runId: previous.runId, automationId: previous.automationId }
        : supplied
      if (!seed) {
        if (input.projection.kind === "delivery_terminal" || input.projection.kind === "retry_expired") {
          // A retained native event outlives presentation history. A durable
          // identity receipt permits ack without inventing a model run.
          result = { applied: true, run: null }
          return existing
        }
        throw new Error("codevalanche_desktop_automation_delivery_projection_run_context_required")
      }
      if (input.projection.runId !== null && seed.runId !== input.projection.runId) {
        throw new Error("codevalanche_desktop_automation_delivery_projection_run_id_mismatch")
      }

      const nativeAuthority: CodevalancheDesktopAutomationNativeAuthorityIdentity = {
        authorityId: input.projection.authorityId,
      }
      const nativeDelivery: CodevalancheDesktopAutomationNativeDeliveryIdentity | undefined =
        input.projection.deliveryId === null
          ? previous?.nativeDelivery
          : { deliveryId: input.projection.deliveryId }
      const nativeRoot: CodevalancheDesktopAutomationNativeRootIdentity | undefined = lease
        ? { rootOccurrenceId: lease.rootOccurrenceId }
        : previous?.nativeRoot
      const nativeProjection: CodevalancheDesktopAutomationNativeProjectionIdentity = {
        projectionId: input.projection.projectionId,
      }
      const nativeProjections = [...(previous?.nativeProjections ?? []), nativeProjection]
      let projected: CodevalancheDesktopAutomationRun = {
        ...seed,
        nativeAuthority,
        ...(nativeDelivery ? { nativeDelivery } : {}),
        ...(nativeRoot ? { nativeRoot } : {}),
        nativeProjections,
      }

      if (input.projection.kind === "delivery_claimed") {
        if (!lease || input.projection.deliveryId === null || input.projection.runId === null) {
          throw new Error("codevalanche_desktop_automation_delivery_projection_claim_context_required")
        }
        // An old claimed event must never reopen a row already made terminal.
        if (previous && previous.outcome !== "running") {
          projected = {
            ...projected,
            outcome: previous.outcome,
            ...(previous.finishedAt ? { finishedAt: previous.finishedAt } : {}),
          }
        } else {
          projected = { ...projected, outcome: "running" }
        }
      } else if (input.projection.kind === "delivery_terminal") {
        const projectedOutcome = input.projection.outcome
        if (projectedOutcome === null) {
          throw new Error("codevalanche_desktop_automation_delivery_projection_outcome_required")
        }
        // Once terminal, a replay or stale event may enrich metadata but cannot
        // replace the user-visible terminal outcome with another state.
        const outcome = previous && previous.outcome !== "running"
          ? previous.outcome
          : input.projection.completionSource === "lease_expiry"
            ? terminalEvidence?.outcome ?? projectedOutcome : projectedOutcome
        projected = {
          ...projected,
          outcome,
          finishedAt: previous && previous.outcome !== "running" && previous.finishedAt
            ? previous.finishedAt
            : new Date(input.projection.occurredAtMs).toISOString(),
          ...(input.projection.interruptedByRestart ? { interruptedByRestart: true } : {}),
          ...(outcome === "canceled" && !projected.canceledAt
            ? { canceledAt: new Date(input.projection.occurredAtMs).toISOString() }
            : {}),
        }
      } else if (input.projection.kind === "retry_expired") {
        projected = { ...projected, retryAttemptsExhausted: true }
      }

      result = { applied: true, run: projected }
      return [...existing, projected]
    },
  })
  await recordCodevalancheDesktopAutomationNativeProjectionReceipt({
    workspaceRoot: input.workspaceRoot,
    projection: input.projection,
  })
  return result
}

}
