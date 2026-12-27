import { ConnectionVerificationReceipt } from "../../../../lib/generated/contracts/connection-verification-receipt.ts"
import { codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import {
  isCodevalancheDesktopConnectionsAvailableFromGlobal, isCodevalancheDesktopConnectionDeleteAvailableFromGlobal,
  createCodevalancheDesktopConnectionFromGlobal, prepareCodevalancheDesktopConnectionFromGlobal,
  activateCodevalancheDesktopConnectionFromGlobal, deleteCodevalancheDesktopConnectionFromGlobal,
  discardCodevalancheDesktopConnectionFromGlobal,
  listCodevalancheDesktopConnectionsFromGlobal,
} from "../../../../lib/desktop/codevalancheDesktopSecretsClient.ts"
import type { CodevalancheConnectionConfigPatch, CodevalancheConnectionSecretPatch, CodevalancheConnectionCredentialProviderId,
  CodevalancheConnectionPublicDto, CodevalancheConnectionWriteResult, CodevalancheConnectionActivateRequest,
  CodevalancheConnectionCreateRequest, CodevalancheConnectionDeleteRequest, CodevalancheConnectionDeleteResult } from "../../../../lib/ai/codevalancheConnectionsContracts.ts"
import { CodevalancheConnectionSecretPatchSchema } from "../../../../lib/ai/codevalancheConnectionsContracts.ts"
import type { CodevalancheConfiguredConnection } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import { CodevalancheConfiguredConnectionVerificationSchema } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import { createCodevalancheSettingsMessage as message } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import type { AiConnectionsResult } from "./aiConnectionsUiContracts.ts"
import type { AiConnectionsOperationOwner, AiConnectionsOwnedCompletion } from "./aiConnectionsOperationOwner.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"
import { readCodevalancheDesktopModeFromGlobal } from "../../../../lib/desktop/codevalancheDesktopModeClient.ts"

type Host = Parameters<typeof createCodevalancheDesktopConnectionFromGlobal>[1]
type Completion = AiConnectionsOwnedCompletion
type Dependencies = { owner: AiConnectionsOperationOwner; host?: Host; fetchImpl?: typeof fetch }
const failure = (connectionId: AiConnectionsResult["connectionId"] = null): Completion => ({ state: "failed", connectionId,
  message: message("settings.aiConnections.operationFailed") })
const pending = (connectionId: AiConnectionsResult["connectionId"] = null): Completion => ({ state: "pending", connectionId,
  message: message("settings.aiConnections.operationPending") })
function uncertain(error: string): boolean {
  return ["connection_bridge_failed", "connection_bridge_invalid", "connection_publication_failed", "connection_io_failed"].includes(error)
}
type Activation = CodevalancheConnectionPublicDto["activation"]
const verifyReply = ConnectionVerificationReceipt.pick({ ok: true, connectionId: true, verification: true })
const sameActivation = (left: Activation, right: Activation) => JSON.stringify(left) === JSON.stringify(right)
type Expected = Omit<CodevalancheConnectionActivateRequest, "mutationId">

/** Read the durable nonce only for the same configuration; never replay the secret-bearing prepare. */
function preparedPending(expected: Expected, host: Host, contextChanged = false): Completion {
  const recover = async (intent: "retry" | "discard"): Promise<Completion> => {
    const listed = await listCodevalancheDesktopConnectionsFromGlobal(host)
    if (!listed.ok) return preparedPending(expected, host, contextChanged)
    const row = listed.connections.find(row => row.connectionId === expected.connectionId)
    if (!row || row.configRevision !== expected.expectedRevision || (row.activation?.activationId ?? null) !== expected.expectedActivationId)
      return failure(expected.connectionId)
    if (row.mutationState !== "prepared" || !row.pendingMutationId) return failure(expected.connectionId)
    const request = { ...expected, mutationId: row.pendingMutationId }
    return intent === "discard" ? discardPrepared(request, host)
      : activated(await activateCodevalancheDesktopConnectionFromGlobal(request, host), request, host, contextChanged)
  }
  return { ...pending(expected.connectionId), pendingMessage: message("settings.aiConnections.preparedKeyPending"),
    retryOwned: () => recover("retry"), cancel: () => recover("discard") }
}
function discardPrepared(request: CodevalancheConnectionActivateRequest, host: Host): Promise<Completion> {
  return (async () => {
    const result = await discardCodevalancheDesktopConnectionFromGlobal({ connectionId: request.connectionId, mutationId: request.mutationId }, host)
    if (!result.ok) return uncertain(result.error) ? { ...pending(request.connectionId), retryOwned: () => discardPrepared(request, host), cancel: () => discardPrepared(request, host) } : failure(request.connectionId)
    return result.runtimeState === "mutation_pending" || result.metadataState === "pending"
      ? { ...pending(request.connectionId), retryOwned: () => discardPrepared(request, host), cancel: () => discardPrepared(request, host) }
      : { state: "completed", connectionId: request.connectionId }
  })()
}

/** These factories are outside the secret-writing scope: retained callbacks own no credential. */
function activationPending(request: CodevalancheConnectionActivateRequest, host: Host, proof: Activation = null, contextChanged = false): Completion {
  const reconcile = async (): Promise<Completion> => {
    // Native explicitly validates this same mutationId and original CAS on every idempotent retry.
    const result = await activateCodevalancheDesktopConnectionFromGlobal(request, host)
    if (!result.ok) return uncertain(result.error) ? activationPending(request, host, proof, contextChanged) : failure(request.connectionId)
    if (proof && !sameActivation(proof, result.connection.activation)) return activationPending(request, host, proof, contextChanged)
    if (result.runtimeState === "mutation_pending" || result.metadataState === "pending")
      return activationPending(request, host, result.connection.activation, contextChanged)
    const listed = await listCodevalancheDesktopConnectionsFromGlobal(host)
    const row = listed.ok ? listed.connections.find(row => row.connectionId === request.connectionId) : null
    if (!listed.ok || listed.metadataState === "pending" || !row || row.mutationState !== "idle"
      || row.configRevision !== result.connection.configRevision || !sameActivation(row.activation, result.connection.activation))
      return activationPending(request, host, result.connection.activation, contextChanged)
    return { state: "completed", connectionId: request.connectionId, ...(contextChanged ? { catalogContextChanged: true as const } : {}), message: message("settings.aiConnections.savedUntested") }
  }
  return { ...pending(request.connectionId), reconcile, retryOwned: reconcile, ...(!proof ? {
    pendingMessage: message("settings.aiConnections.preparedKeyPending"), cancel: () => discardPrepared(request, host),
  } : {}) }
}
function activated(result: CodevalancheConnectionWriteResult, request: CodevalancheConnectionActivateRequest, host: Host, contextChanged: boolean): Completion {
  if (!result.ok) return uncertain(result.error) ? activationPending(request, host, null, contextChanged) : failure(request.connectionId)
  return result.runtimeState === "mutation_pending" || result.metadataState === "pending"
    ? activationPending(request, host, result.connection.activation, contextChanged)
    : { state: "completed", connectionId: result.connection.connectionId, ...(contextChanged ? { catalogContextChanged: true as const } : {}), message: message("settings.aiConnections.savedUntested") }
}
function recoverDraft(request: CodevalancheConnectionCreateRequest, host: Host): Completion {
  return { ...pending(), retryOwned: async () => {
    const result = await createCodevalancheDesktopConnectionFromGlobal(request, host)
    // A recovered create proves only an empty draft. The user must enter the key again.
    return !result.ok && uncertain(result.error) ? recoverDraft(request, host)
      : failure(result.ok ? result.connection.connectionId : null)
  } }
}
function deleted(result: CodevalancheConnectionDeleteResult, request: CodevalancheConnectionDeleteRequest,
  host: Host): Completion {
  if (!result.ok && !uncertain(result.error)) return failure(request.connectionId)
  if (!result.ok || result.runtimeState === "mutation_pending" || result.metadataState === "pending") {
    const reconcile = async (): Promise<Completion> => deleted(await deleteCodevalancheDesktopConnectionFromGlobal(request, host), request, host)
    return { ...pending(request.connectionId), reconcile, retryOwned: reconcile }
  }
  return { state: "completed", connectionId: request.connectionId, connectionEffect: "retire_api", catalogContextChanged: true, message: message("settings.aiConnections.removed") }
}
function base(entry: CodevalancheConfiguredConnection) {
  return entry.kind === "api_key" && entry.configurationRevision !== null
    ? { connectionId: entry.connectionId, expectedRevision: entry.configurationRevision, expectedActivationId: entry.stateVector.activationId } : null
}

/** All secret writes use exact native instance operations. HTTP carries no credential. */
export function createAiConnectionApiActions(dependencies: Dependencies) {
  const { owner, host } = dependencies
  const available = isCodevalancheDesktopConnectionsAvailableFromGlobal(host)
  const deleteAvailable = isCodevalancheDesktopConnectionDeleteAvailableFromGlobal(host)
  async function mutate(row: Pick<CodevalancheConnectionPublicDto, "connectionId" | "configRevision" | "activation">,
    patch: CodevalancheConnectionConfigPatch, secret: CodevalancheConnectionSecretPatch, onStoreUnavailable?: () => Promise<Completion>): Promise<Completion> {
    const expected = { connectionId: row.connectionId, expectedRevision: row.configRevision,
      expectedActivationId: row.activation?.activationId ?? null }
    const prepared = await prepareCodevalancheDesktopConnectionFromGlobal({ ...expected, patch, secret }, host)
    if (!prepared.ok && prepared.error === "encryption_unavailable" && onStoreUnavailable) return onStoreUnavailable()
    if (!prepared.ok) return uncertain(prepared.error) ? preparedPending(expected, host, secret.operation !== "preserve" || patch.runConfig !== undefined) : failure(row.connectionId)
    const request = { ...expected, mutationId: prepared.mutationId }
    return activated(await activateCodevalancheDesktopConnectionFromGlobal(request, host), request, host,
      secret.operation !== "preserve" || patch.enabledForNewRuns !== undefined || patch.runConfig !== undefined)
  }
  return {
    available, deleteAvailable,
    recoverPrepared(entry: CodevalancheConfiguredConnection, intent: "retry" | "discard") {
      const existing = owner.read().find(operation => operation.connectionId === entry.connectionId && (operation.phase === "pending" || operation.phase === "waiting"))
      if (existing && (intent === "retry" ? existing.retry : existing.cancel)) return (intent === "retry" ? existing.retry! : existing.cancel!)()
      return owner.run({ connectionId: entry.connectionId, allowPendingRecovery: true }, async () => {
        const expected = base(entry)
        if (!available || !expected) return failure(entry.connectionId)
        const completion = preparedPending(expected, host, true)
        return (intent === "retry" ? completion.retryOwned! : completion.cancel!)()
      })
    },
    create(providerId: CodevalancheConnectionCredentialProviderId, label: string, secret: string, runConfig?: CodevalancheConnectionConfigPatch["runConfig"]) {
      const request = { requestId: globalThis.crypto.randomUUID(), providerId, label: label.trim() }
      return owner.run({ offerId: `api:${providerId}` }, async () => {
        // The key is checked against the same contract the prepare step uses BEFORE the native row is made. A key the
        // prepare would refuse used to fail only after create, which left a keyless connection behind on every try
        // (and the Add wizard then offered "Use existing" for it). Now such a key leaves nothing behind.
        if (!available || !CodevalancheConnectionSecretPatchSchema.safeParse({ operation: "set", value: secret }).success) return failure()
        const created = await createCodevalancheDesktopConnectionFromGlobal(request, host)
        if (!created.ok) return uncertain(created.error) ? recoverDraft(request, host) : failure()
        // Linux: with no Secret Service (keyring) the key cannot be kept, and plaintext is never an option. The
        // person is told why, and the keyless draft this attempt made is removed instead of left behind.
        const storeUnavailable = readCodevalancheDesktopModeFromGlobal().platform === "linux" && deleteAvailable
          ? async (): Promise<Completion> => {
            await deleteCodevalancheDesktopConnectionFromGlobal({ requestId: globalThis.crypto.randomUUID(),
              connectionId: created.connection.connectionId, expectedRevision: created.connection.configRevision,
              expectedActivationId: created.connection.activation?.activationId ?? null }, host).catch(() => null)
            return { state: "failed", connectionId: null, message: message("settings.aiConnections.secretStoreUnavailableLinux") }
          }
          : undefined
        return mutate(created.connection, runConfig ? { runConfig } : {}, { operation: "set", value: secret }, storeUnavailable)
      })
    },
    patch(entry: CodevalancheConfiguredConnection, patch: CodevalancheConnectionConfigPatch, secret: CodevalancheConnectionSecretPatch) {
      return owner.run({ connectionId: entry.connectionId }, async () => {
        const expected = base(entry)
        if (!available || !expected) return failure(entry.connectionId)
        return mutate({ connectionId: entry.connectionId, configRevision: expected.expectedRevision,
          activation: entry.stateVector.activationId ? { activationId: entry.stateVector.activationId } as CodevalancheConnectionPublicDto["activation"] : null }, patch, secret)
      })
    },
    remove(entry: CodevalancheConfiguredConnection) {
      const requestId = globalThis.crypto.randomUUID()
      return owner.run({ connectionId: entry.connectionId, allowPendingRecovery: true }, async () => {
        const expected = base(entry)
        if (!deleteAvailable || !expected) return failure(entry.connectionId)
        const request = { ...expected, requestId }
        return deleted(await deleteCodevalancheDesktopConnectionFromGlobal(request, host), request, host)
      })
    },
    verify(entry: CodevalancheConfiguredConnection) {
      return owner.observe({ connectionId: entry.connectionId }, async () => {
        const expected = base(entry)
        if (!expected?.expectedActivationId) return failure(entry.connectionId)
        let response: Response, result: unknown
        try {
          response = await (dependencies.fetchImpl ?? codevalancheRouteFetch)(codevalancheRoutePath("/api/codevalanche-desktop/connections/verify"), { method: "POST",
            headers: { "content-type": "application/json" }, body: JSON.stringify({ ...expected, intent: "verify" }) })
          result = await response.json()
        } catch {
          // This check reads model metadata only. An unknown read cannot strand a credential-write lock.
          return failure(entry.connectionId)
        }
        const body = verifyReply.safeParse(result).data
        if (!response.ok || !body) return failure(entry.connectionId)
        const verification = CodevalancheConfiguredConnectionVerificationSchema.safeParse(body.verification)
        if (body.connectionId !== entry.connectionId || !verification.success
          || verification.data.descriptiveVerificationContext.connectionId !== entry.connectionId
          || verification.data.descriptiveVerificationContext.configRevision !== entry.configurationRevision
          || verification.data.descriptiveVerificationContext.providerId !== entry.driverId
          || verification.data.descriptiveVerificationContext.credentialRef?.credentialId !== entry.stateVector.credentialRef?.credentialId
          || verification.data.descriptiveVerificationContext.credentialRef?.version !== entry.stateVector.credentialRef?.version
          || verification.data.descriptiveVerificationContext.activationId !== entry.stateVector.activationId) return failure(entry.connectionId)
        return verification.data.receipt.state === "checking" ? { state: "pending", connectionId: entry.connectionId,
          pendingMessage: message("settings.aiConnections.working") }
          : verification.data.receipt.state === "verified" ? { state: "completed", connectionId: entry.connectionId }
            : failure(entry.connectionId)
      })
    },
  }
}
