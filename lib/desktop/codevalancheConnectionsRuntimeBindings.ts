import { createHash, randomUUID } from "node:crypto"
import { retireCodevalancheDesktopModelsRouteStaleAnswers } from "./codevalancheDesktopModelsRouteCache.ts"
import {
  CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS,
  type CodevalancheConnectionCredentialProviderId,
  type CodevalancheConnectionActivationRecord,
  type CodevalancheConnectionRunConfig,
} from "../ai/codevalancheConnectionsContracts.ts"
import { deriveCodevalancheProviderInstance } from "../ai/codevalancheProviderConnectionDerivation.ts"
import { resolveCodevalancheProviderDriverAlias } from "../ai/providerIdentity.ts"
import { projectCodevalancheConnectionBindingStateVector } from "../ai/codevalancheConnectionStateVector.ts"
import type { CodevalancheConnectionsInventorySnapshot, CodevalancheConnectionsPublicInventory } from "../ai/codevalancheConnectionsInventory.ts"
import {
  CodevalancheConnectionPrivateBindingSchema,
  CodevalancheConnectionsPrivateRequestSchema,
  type CodevalancheConnectionPrivateBinding,
  type CodevalancheConnectionsPrivateRequest,
  type CodevalancheConnectionMutationEffect,
} from "./codevalancheConnectionsPrivatePublication.ts"

type PublicationResult = Readonly<Record<string, unknown>> & { readonly ok: boolean }
type Fence = { readonly mutationId: string; readonly expectedActivationId: string | null; readonly mutationEffect: CodevalancheConnectionMutationEffect; readonly revoked: boolean }
type Terminal = { readonly connectionId: string; readonly digest: string; readonly activationId: string | null; readonly mutationEffect: CodevalancheConnectionMutationEffect; readonly removed?: true }
export type CodevalancheConnectionRunLease = {
  readonly connectionId: string
  readonly providerId: CodevalancheConnectionCredentialProviderId
  readonly activation: CodevalancheConnectionActivationRecord
}
type Registration = { readonly lease: CodevalancheConnectionRunLease | null; readonly listener: () => void; readonly ambientProviderId?: CodevalancheConnectionCredentialProviderId }
type LeaseValue = { readonly binding: CodevalancheConnectionPrivateBinding; readonly epoch: string; readonly generation: number }

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}
function digest(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex") }
function fail(reason: string): PublicationResult { return { ok: false, reason } }
function sameBinding(a: CodevalancheConnectionPrivateBinding | undefined, b: CodevalancheConnectionPrivateBinding | undefined): boolean {
  return a === undefined || b === undefined ? a === b : digest(a) === digest(b)
}
function sameExecution(a: CodevalancheConnectionPrivateBinding | undefined, b: CodevalancheConnectionPrivateBinding | undefined): boolean {
  if (!a || !b) return a === b
  const execution = (binding: CodevalancheConnectionPrivateBinding) => ({
    connectionId: binding.connectionId, providerId: binding.providerId,
    credentialValue: binding.credentialValue, credentialRef: binding.activation.credentialRef,
    storeEpoch: binding.activation.storeEpoch, policyId: binding.activation.policyId,
    policyRevision: binding.activation.policyRevision, runConfig: binding.runConfig,
  })
  return digest(execution(a)) === digest(execution(b))
}
function effectFrame(effect: CodevalancheConnectionMutationEffect) {
  return effect === "preserve_active" ? { mutationEffect: effect } : {}
}
function legacyAlias(providerId: CodevalancheConnectionCredentialProviderId): string | null {
  if (providerId === "openai-compatible-cloud") return null
  const driverId = resolveCodevalancheProviderDriverAlias(providerId)
  return driverId ? deriveCodevalancheProviderInstance({ driverId, binding: { kind: "account", accountRef: null } }).providerInstanceId : null
}
function leaseError(code: string): never { throw new Error(code) }
function publicActivation(value: CodevalancheConnectionActivationRecord): CodevalancheConnectionActivationRecord {
  return Object.freeze({ ...value, credentialRef: value.credentialRef ? Object.freeze({ ...value.credentialRef }) : null })
}

/**
 * A cache of native's atomic publication, never a second credential store.
 * Private values live only behind private fields/WeakMap and never in receipts.
 */
export class CodevalancheConnectionsRuntimeAuthority {
  readonly #incarnationId = randomUUID()
  #epoch: string | null = null
  #revision: number | null = null
  #inventory: CodevalancheConnectionsInventorySnapshot | null = null
  #inventoryStale = false
  #entries = new Map<string, CodevalancheConnectionPrivateBinding>()
  #defaults = new Map<CodevalancheConnectionCredentialProviderId, string>()
  #fences = new Map<string, Fence>()
  #terminals = new Map<string, Terminal>()
  #leases = new WeakMap<CodevalancheConnectionRunLease, LeaseValue>()
  #generations = new Map<string, number>()
  #revocations = new Set<Registration>()
  #newRunEligibility = new Set<Registration>()

  apply(value: unknown): PublicationResult {
    const before = this.modelsAuthorityKey()
    try { return this.#apply(value) } finally {
      // Initial hydration preserves the launch snapshot contract. A change to
      // a known legacy default retires old answers, including in-flight work.
      if (before !== null && before !== this.modelsAuthorityKey()) retireCodevalancheDesktopModelsRouteStaleAnswers()
    }
  }

  #apply(value: unknown): PublicationResult {
    const parsed = CodevalancheConnectionsPrivateRequestSchema.safeParse(value)
    if (!parsed.success) {
      this.#invalidateMalformedPublication(value)
      return fail("connection_publication_invalid")
    }
    const request = parsed.data
    if (request.operation === "challenge") return { ok: true, incarnationId: this.#incarnationId }
    if (request.incarnationId !== this.#incarnationId) return fail("connection_incarnation_mismatch")
    if (request.operation === "inventory") return this.#publishInventory(request)
    if (request.operation === "status") return this.#status(request.connectionId)
    if (request.operation === "snapshot") {
      const answer = this.#snapshot(request)
      if (!answer.ok) this.#invalidateMalformedPublication(request)
      return answer
    }
    if (this.#epoch === null) return fail("connection_runtime_cold")
    if (request.storeEpoch !== this.#epoch) return fail("connection_store_epoch_mismatch")
    if (request.operation === "fence") return this.#fence(request)
    if (request.operation === "remove") return this.#remove(request)
    return this.#publish(request)
  }

  #publishInventory(request: Extract<CodevalancheConnectionsPrivateRequest, { operation: "inventory" }>): PublicationResult {
    const { operation: _operation, incarnationId: _incarnationId, ...snapshot } = request
    const previous = this.#inventory
    if ((this.#epoch !== null && snapshot.storeEpoch !== this.#epoch)
      || (previous && snapshot.storeEpoch !== previous.storeEpoch)) return fail("connection_store_epoch_mismatch")
    if ((this.#revision !== null && snapshot.storeRevision < this.#revision)
      || (previous && (snapshot.metadataRevision < previous.metadataRevision || snapshot.storeRevision < previous.storeRevision))) {
      return fail("connection_inventory_stale")
    }
    if (previous && snapshot.metadataRevision === previous.metadataRevision && digest(snapshot) !== digest(previous)) {
      return fail("connection_inventory_revision_conflict")
    }
    // Freeze a private copy so descriptive consumers cannot rewrite native's
    // next comparison or lend authority to a modified activation reference.
    const frozen = structuredClone(snapshot)
    for (const row of frozen.connections) {
      if (row.credentialRef) Object.freeze(row.credentialRef)
      if (row.activation) { if (row.activation.credentialRef) Object.freeze(row.activation.credentialRef); Object.freeze(row.activation) }
      Object.freeze(row)
    }
    Object.freeze(frozen.connections)
    this.#inventory = Object.freeze(frozen)
    this.#inventoryStale = this.#fences.size > 0
    return { ok: true, incarnationId: this.#incarnationId, storeEpoch: snapshot.storeEpoch,
      storeRevision: snapshot.storeRevision, metadataRevision: snapshot.metadataRevision, state: "current" }
  }

  /** A descriptive native snapshot; this path never initializes credentials. */
  publicInventory(): CodevalancheConnectionsPublicInventory {
    return { state: this.#inventory === null ? "cold" : this.#inventoryStale ? "stale" : "current", snapshot: this.#inventory }
  }

  #retireInventory(): void { if (this.#inventory !== null) this.#inventoryStale = true }

  #status(connectionId: string): PublicationResult {
    const binding = this.#entries.get(connectionId)
    const fence = this.#fences.get(connectionId)
    const terminal = [...this.#terminals.entries()].find(([, entry]) =>
      entry.connectionId === connectionId && (entry.removed && !binding || entry.activationId === binding?.activation.activationId))
    return {
      ok: true, incarnationId: this.#incarnationId, storeEpoch: this.#epoch, storeRevision: this.#revision,
      connectionId, mutationId: fence?.mutationId ?? terminal?.[0] ?? null,
      activationId: binding?.activation.activationId ?? null,
      state: this.#epoch === null ? "cold" : fence ? "fenced" : binding ? "ready" : terminal?.[1].removed ? "removed" : "missing",
      ...effectFrame(fence?.mutationEffect ?? terminal?.[1].mutationEffect ?? "revoke_active"),
    }
  }

  #snapshot(request: Extract<CodevalancheConnectionsPrivateRequest, { operation: "snapshot" }>): PublicationResult {
    if (this.#inventory && request.storeEpoch !== this.#inventory.storeEpoch) return fail("connection_store_epoch_mismatch")
    // A cold sidecar must not boot older credentials after learning a newer
    // native state. Once initialized, existing binding/fence rules continue
    // to own execution; unrelated metadata cannot revoke an active lease.
    if (this.#epoch === null && this.#inventory && request.storeRevision < this.#inventory.storeRevision) return fail("connection_snapshot_stale")
    if (this.#epoch !== null && request.storeEpoch !== this.#epoch) return fail("connection_store_epoch_mismatch")
    if (this.#revision !== null && request.storeRevision < this.#revision) return fail("connection_snapshot_stale")
    const entries = new Map<string, CodevalancheConnectionPrivateBinding>()
    for (const binding of request.connections) {
      if (entries.has(binding.connectionId) || binding.activation.storeEpoch !== request.storeEpoch) return fail("connection_snapshot_invalid")
      entries.set(binding.connectionId, binding)
    }
    const defaults = new Map<CodevalancheConnectionCredentialProviderId, string>()
    for (const [providerId, connectionId] of Object.entries(request.legacyDefaults)) {
      if (providerId === "openai-compatible-cloud" || !(CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS as readonly string[]).includes(providerId)
        || entries.get(connectionId)?.providerId !== providerId) return fail("connection_legacy_alias_invalid")
      defaults.set(providerId as CodevalancheConnectionCredentialProviderId, connectionId)
    }
    const recovery = request.recovery ?? {}
    if (this.#epoch !== null) {
      const affected = new Set([...this.#entries.keys(), ...entries.keys(), ...Object.keys(recovery)])
      for (const id of affected) {
        const recovering = Object.hasOwn(recovery, id)
        if (recovering) {
          const fence = this.#fences.get(id)
          const record = recovery[id]!
          const mutationId = typeof record === "string" ? record : record.mutationId
          const mutationEffect = typeof record === "string" ? "revoke_active" : record.mutationEffect
          const draftTombstone = fence?.expectedActivationId === null && !this.#entries.has(id) && !entries.has(id)
          if (fence?.mutationId !== mutationId || (!entries.has(id) && !draftTombstone)) return fail("connection_recovery_fence_mismatch")
          if (fence.mutationEffect !== mutationEffect) {
            this.#invalidate(id)
            return fail("connection_recovery_effect_mismatch")
          }
          const before = this.#entries.get(id)
          const after = entries.get(id)
          if (mutationEffect === "preserve_active" && !sameExecution(before, after)) {
            this.#invalidate(id)
            return fail("connection_preserve_execution_mismatch")
          }
          if (after && !sameBinding(before, after)
            && (after.providerId !== (before?.providerId ?? after.providerId)
              || after.activation.activationId === before?.activation.activationId
              || after.activation.configRevision !== (before?.activation.configRevision ?? 0) + 1)) {
            if (mutationEffect === "preserve_active") this.#invalidate(id)
            return fail("connection_recovery_pair_invalid")
          }
        } else if (!sameBinding(this.#entries.get(id), entries.get(id))) return fail("connection_recovery_required")
      }
      for (const providerId of CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS) {
        const before = this.#defaults.get(providerId)
        const after = defaults.get(providerId)
        if (before !== after && (before !== undefined || !after || !Object.hasOwn(recovery, after))) {
          return fail("connection_recovery_alias_mismatch")
        }
      }
      // Equal revision may acknowledge only the exact current pair; recovery
      // can release its named fence after native has reconciled unchanged disk.
      if (request.storeRevision === this.#revision && [...affected].some((id) =>
        !sameBinding(this.#entries.get(id), entries.get(id)))) {
        for (const id of Object.keys(recovery)) if (this.#fences.get(id)?.mutationEffect === "preserve_active") this.#invalidate(id)
        return fail("connection_snapshot_revision_conflict")
      }
    } else if (Object.keys(recovery).length > 0) return fail("connection_recovery_fence_mismatch")

    // Install after the entire inventory and alias map pass validation.
    this.#entries = entries
    this.#defaults = defaults
    this.#epoch = request.storeEpoch
    this.#revision = request.storeRevision
    if (this.#inventory && this.#inventory.storeRevision < request.storeRevision) this.#retireInventory()
    for (const [id, record] of Object.entries(recovery)) {
      const mutationId = typeof record === "string" ? record : record.mutationId
      const mutationEffect = typeof record === "string" ? "revoke_active" : record.mutationEffect
      const binding = this.#entries.get(id)
      this.#terminals.set(mutationId, {
        connectionId: id,
        digest: digest({ binding: binding ?? null, legacyDefault: binding ? this.#defaults.get(binding.providerId) === id : false }),
        activationId: binding?.activation.activationId ?? null,
        mutationEffect,
      })
      this.#fences.delete(id)
    }
    this.#notifyRevocations()
    this.#notifyNewRunEligibility()
    return { ok: true, incarnationId: this.#incarnationId, storeEpoch: this.#epoch, storeRevision: this.#revision, state: "ready" }
  }

  #fence(request: Extract<CodevalancheConnectionsPrivateRequest, { operation: "fence" }>): PublicationResult {
    if ([...this.#terminals.values()].some(terminal => terminal.connectionId === request.connectionId && terminal.removed)) return fail("connection_instance_removed")
    const mutationEffect = request.mutationEffect ?? "revoke_active"
    if (this.#terminals.has(request.mutationId)) return fail("connection_mutation_terminal")
    const current = this.#entries.get(request.connectionId)?.activation.activationId ?? null
    if (current !== request.expectedActivationId) return fail("connection_activation_conflict")
    if (mutationEffect === "preserve_active" && current === null) return fail("connection_preserve_execution_mismatch")
    const existing = this.#fences.get(request.connectionId)
    if (existing && (existing.mutationId !== request.mutationId || existing.expectedActivationId !== request.expectedActivationId || existing.mutationEffect !== mutationEffect)) {
      return fail("connection_mutation_pending")
    }
    if ([...this.#fences].some(([id, fence]) => id !== request.connectionId && fence.mutationId === request.mutationId)) {
      return fail("connection_mutation_conflict")
    }
    if (!existing) {
      this.#fences.set(request.connectionId, { mutationId: request.mutationId, expectedActivationId: request.expectedActivationId, mutationEffect, revoked: false })
      this.#retireInventory()
    }
    if (mutationEffect === "revoke_active") this.#invalidate(request.connectionId)
    this.#notifyNewRunEligibility()
    return { ok: true, incarnationId: this.#incarnationId, storeEpoch: this.#epoch, connectionId: request.connectionId, mutationId: request.mutationId, state: "fenced", ...effectFrame(mutationEffect) }
  }

  #publish(request: Extract<CodevalancheConnectionsPrivateRequest, { operation: "publish" }>): PublicationResult {
    if (request.providerId === "openai-compatible-cloud" && request.legacyDefault) return fail("connection_legacy_alias_invalid")
    const mutationEffect = request.mutationEffect ?? "revoke_active"
    const fence = this.#fences.get(request.connectionId)
    const reject = (reason: string) => {
      if (fence?.mutationId === request.mutationId && fence.mutationEffect === "preserve_active") this.#invalidate(request.connectionId)
      return fail(reason)
    }
    const parsed = CodevalancheConnectionPrivateBindingSchema.safeParse({
      connectionId: request.connectionId, providerId: request.providerId, activation: request.activation,
      credentialValue: request.credentialValue, runConfig: request.runConfig,
    })
    if (!parsed.success || request.activation.storeEpoch !== this.#epoch) return reject("connection_publication_pair_invalid")
    const binding = parsed.data
    const identity = digest({ binding, legacyDefault: request.legacyDefault })
    const terminal = this.#terminals.get(request.mutationId)
    if (terminal) {
      if (fence || terminal.connectionId !== request.connectionId || terminal.digest !== identity || terminal.mutationEffect !== mutationEffect
        || !sameBinding(this.#entries.get(request.connectionId), binding)) return fail("connection_mutation_conflict")
    } else {
      if (request.storeRevision <= this.#revision!) return reject("connection_publication_stale")
      if (!fence || fence.mutationId !== request.mutationId) return fail("connection_fence_required")
      if (fence.mutationEffect !== mutationEffect) return reject("connection_publication_effect_mismatch")
      const previous = this.#entries.get(request.connectionId)
      if (mutationEffect === "preserve_active" && !sameExecution(previous, binding)) return reject("connection_preserve_execution_mismatch")
      if (previous && previous.providerId !== request.providerId) return reject("connection_provider_mismatch")
      if (request.activation.activationId === fence.expectedActivationId
        || request.activation.configRevision !== (previous?.activation.configRevision ?? 0) + 1) return reject("connection_activation_conflict")
      const oldDefault = this.#defaults.get(request.providerId)
      if ((request.legacyDefault && oldDefault && oldDefault !== request.connectionId)
        || (!request.legacyDefault && oldDefault === request.connectionId)) return reject("connection_legacy_alias_invalid")
      this.#entries.set(request.connectionId, binding)
      if (request.legacyDefault) this.#defaults.set(request.providerId, request.connectionId)
      // A newly stored default retires that provider's ambient-env runs.
      if (request.legacyDefault && oldDefault === undefined) this.#notifyRevocations()
      this.#revision = request.storeRevision
      if (this.#inventory && this.#inventory.storeRevision < request.storeRevision) this.#retireInventory()
      this.#terminals.set(request.mutationId, { connectionId: request.connectionId, digest: identity, activationId: binding.activation.activationId, mutationEffect })
      this.#fences.delete(request.connectionId)
    }
    this.#notifyNewRunEligibility()
    return { ok: true, incarnationId: this.#incarnationId, storeEpoch: this.#epoch, connectionId: request.connectionId, mutationId: request.mutationId, activationId: binding.activation.activationId, state: "ready", ...effectFrame(mutationEffect) }
  }

  #remove(request: Extract<CodevalancheConnectionsPrivateRequest, { operation: "remove" }>): PublicationResult {
    const { operation: _operation, incarnationId: _incarnation, storeEpoch: _epoch, storeRevision: _revision, ...intent } = request
    const identity = digest(intent)
    const terminal = this.#terminals.get(request.mutationId)
    const current = this.#entries.get(request.connectionId)
    const fence = this.#fences.get(request.connectionId)
    if (terminal) {
      if (!terminal.removed || terminal.connectionId !== request.connectionId || terminal.digest !== identity || current || fence) return fail("connection_mutation_conflict")
    } else {
      if (request.storeRevision < this.#revision!) return fail("connection_publication_stale")
      if (!fence || fence.mutationId !== request.mutationId || fence.mutationEffect !== "revoke_active"
        || fence.expectedActivationId !== request.expectedActivationId) return fail("connection_fence_required")
      if ((current?.activation.activationId ?? null) !== request.expectedActivationId) return fail("connection_activation_conflict")
      if (current && current.providerId !== request.providerId) return fail("connection_provider_mismatch")
      const oldDefault = this.#defaults.get(request.providerId)
      if (request.legacyDefault ? oldDefault !== undefined && oldDefault !== request.connectionId : oldDefault === request.connectionId) return fail("connection_legacy_alias_invalid")
      this.#entries.delete(request.connectionId)
      if (oldDefault === request.connectionId) this.#defaults.delete(request.providerId)
      this.#revision = request.storeRevision
      this.#retireInventory()
      this.#terminals.set(request.mutationId, { connectionId: request.connectionId, digest: identity, activationId: null, mutationEffect: "revoke_active", removed: true })
      this.#fences.delete(request.connectionId)
    }
    this.#notifyRevocations()
    this.#notifyNewRunEligibility()
    return { ok: true, incarnationId: this.#incarnationId, storeEpoch: this.#epoch, storeRevision: this.#revision,
      connectionId: request.connectionId, mutationId: request.mutationId, state: "removed" }
  }

  capture(input: { readonly connectionId: string; readonly providerId: CodevalancheConnectionCredentialProviderId }): CodevalancheConnectionRunLease | null {
    if (input.providerId === "openai-compatible-cloud" && !input.connectionId.startsWith("cvconn_")) return leaseError("connection_instance_unknown")
    const alias = legacyAlias(input.providerId)
    const isAlias = input.connectionId === alias
      || input.connectionId === `codevalanche-secret://${input.providerId}`
      || input.connectionId === `secret://${input.providerId}`
    const isManaged = input.connectionId.startsWith("cvconn_")
    if (!isManaged && !isAlias) return null
    if (this.#epoch === null) return isManaged ? leaseError("connection_runtime_cold") : null
    // A legacy alias with no stored default keeps 1.0.1's ambient env key
    // (null = caller reads its own env); a stored default always wins.
    if (isAlias && !this.#defaults.has(input.providerId)) return null
    const id = isAlias ? this.#defaults.get(input.providerId) : input.connectionId
    if (!id || !this.#entries.has(id)) return leaseError("connection_instance_missing")
    if (this.#fences.has(id)) return leaseError("connection_mutation_pending")
    const binding = this.#entries.get(id)!
    if (binding.providerId !== input.providerId) return leaseError("connection_provider_mismatch")
    if (!binding.activation.enabledForNewRuns) return leaseError("connection_disabled")
    if (binding.credentialValue === null) return leaseError("connection_credential_missing")
    const activation = publicActivation(binding.activation)
    const lease = Object.freeze({ connectionId: binding.connectionId, providerId: binding.providerId, activation })
    this.#leases.set(lease, { binding, epoch: this.#epoch, generation: this.#generations.get(id) ?? 0 })
    return lease
  }

  isCurrent(lease: CodevalancheConnectionRunLease): boolean {
    const value = this.#leases.get(lease)
    const fence = this.#fences.get(lease.connectionId)
    return !!value && value.epoch === this.#epoch && value.generation === (this.#generations.get(lease.connectionId) ?? 0)
      && (!fence || (fence.mutationEffect === "preserve_active" && !fence.revoked))
      && sameExecution(value.binding, this.#entries.get(lease.connectionId))
  }

  isEligibleForNewRun(lease: CodevalancheConnectionRunLease): boolean {
    return this.isCurrent(lease) && !this.#fences.has(lease.connectionId)
      && this.#entries.get(lease.connectionId)?.activation.enabledForNewRuns === true
  }

  /** One-shot loss of eligibility while a new native turn is still preparing. */
  onNewRunEligibilityChange(lease: CodevalancheConnectionRunLease | null, listener: () => void, ambientProviderId?: CodevalancheConnectionCredentialProviderId): () => void {
    if (lease ? !this.isEligibleForNewRun(lease) : !this.isAmbientCurrent(ambientProviderId)) { listener(); return () => {} }
    const registration = { lease, listener, ambientProviderId }
    this.#newRunEligibility.add(registration)
    return () => { this.#newRunEligibility.delete(registration) }
  }

  #notifyNewRunEligibility(): void {
    for (const registration of this.#newRunEligibility) {
      const eligible = registration.lease ? this.isEligibleForNewRun(registration.lease) : this.isAmbientCurrent(registration.ambientProviderId)
      if (eligible) continue
      this.#newRunEligibility.delete(registration)
      try { registration.listener() } catch { /* admission remains closed */ }
    }
  }

  #invalidate(connectionId: string): void {
    const fence = this.#fences.get(connectionId)
    if (!fence || fence.revoked) return
    this.#fences.set(connectionId, { ...fence, revoked: true })
    this.#generations.set(connectionId, (this.#generations.get(connectionId) ?? 0) + 1)
    this.#notifyRevocations()
    this.#notifyNewRunEligibility()
  }

  #invalidateMalformedPublication(value: unknown): void {
    if (!value || typeof value !== "object") return
    const raw = value as Record<string, unknown>
    if (raw.incarnationId !== this.#incarnationId || raw.storeEpoch !== this.#epoch) return
    if (raw.operation === "publish" && typeof raw.connectionId === "string") {
      const fence = this.#fences.get(raw.connectionId)
      if (fence && fence.mutationId === raw.mutationId && fence.mutationEffect === "preserve_active") this.#invalidate(raw.connectionId)
    } else if (raw.operation === "snapshot" && raw.recovery && typeof raw.recovery === "object") {
      for (const [id, record] of Object.entries(raw.recovery)) {
        const mutation = record && typeof record === "object" ? (record as Record<string, unknown>).mutationId : record
        const fence = this.#fences.get(id)
        if (fence && fence.mutationId === mutation && fence.mutationEffect === "preserve_active") this.#invalidate(id)
      }
    }
  }

  hasNativeSnapshot(): boolean { return this.#epoch !== null }

  /**
   * An ambient (no-lease) legacy run stays current until native stores a
   * default for its provider. Without a provider (older callers) any native
   * snapshot retires it, as before.
   */
  isAmbientCurrent(providerId?: CodevalancheConnectionCredentialProviderId): boolean {
    return providerId ? !this.#defaults.has(providerId) : !this.hasNativeSnapshot()
  }

  /** Cache identity for legacy default aliases only; no key bytes or display metadata. */
  modelsAuthorityKey(): string | null {
    if (this.#epoch === null) return null
    return digest({ epoch: this.#epoch, defaults: [...this.#defaults].sort(([left], [right]) => left.localeCompare(right)).map(([providerId, connectionId]) => {
      const binding = this.#entries.get(connectionId)
      return { providerId, connectionId, generation: this.#generations.get(connectionId) ?? 0,
        credentialRef: binding?.activation.credentialRef ?? null,
        enabled: binding?.activation.enabledForNewRuns ?? false,
        policyId: binding?.activation.policyId ?? null, policyRevision: binding?.activation.policyRevision ?? null }
    }) })
  }

  /** Internal cancellation only; no credential or callable authority is returned. */
  onRevocation(lease: CodevalancheConnectionRunLease | null, listener: () => void, ambientProviderId?: CodevalancheConnectionCredentialProviderId): () => void {
    if (lease ? !this.isCurrent(lease) : !this.isAmbientCurrent(ambientProviderId)) { listener(); return () => {} }
    const registration = { lease, listener, ambientProviderId }
    this.#revocations.add(registration)
    return () => { this.#revocations.delete(registration) }
  }

  #notifyRevocations(): void {
    for (const registration of this.#revocations) {
      const stale = registration.lease ? !this.isCurrent(registration.lease) : !this.isAmbientCurrent(registration.ambientProviderId)
      if (!stale) continue
      this.#revocations.delete(registration)
      // A cancellation observer cannot roll back a native publication or keep
      // another revoked invocation's observer from being notified.
      try { registration.listener() } catch { /* publication remains fenced */ }
    }
  }

  readCredential(lease: CodevalancheConnectionRunLease): string {
    const value = this.#leases.get(lease)
    if (!value) return leaseError("connection_run_lease_invalid")
    if (!this.isCurrent(lease)) return leaseError("connection_run_lease_stale")
    return value.binding.credentialValue ?? leaseError("connection_credential_missing")
  }

  readRunConfig(lease: CodevalancheConnectionRunLease): CodevalancheConnectionRunConfig {
    const value = this.#leases.get(lease)
    if (!value) return leaseError("connection_run_lease_invalid")
    if (!this.isCurrent(lease)) return leaseError("connection_run_lease_stale")
    return { ...value.binding.runConfig }
  }

  publicState() {
    const snapshot = {
      initialized: this.#epoch !== null, storeEpoch: this.#epoch, storeRevision: this.#revision,
      connections: [...this.#entries.values()].map((binding) => ({
        connectionId: binding.connectionId, providerId: binding.providerId, activation: publicActivation(binding.activation),
        mutationPending: this.#fences.has(binding.connectionId),
      })),
    }
    const observedAt = new Date().toISOString()
    return { ...snapshot, connections: snapshot.connections.map(binding => ({ ...binding,
      stateVector: projectCodevalancheConnectionBindingStateVector({ binding, revision: this.#revision ?? 0,
        observedAt, freshness: "current", runtime: snapshot }),
    })) }
  }
}

const CELL = Symbol.for("codevalanche.connections.private-runtime-authority.v1")
export function getCodevalancheConnectionsRuntimeAuthority(): CodevalancheConnectionsRuntimeAuthority {
  const globalCell = globalThis as typeof globalThis & { [CELL]?: CodevalancheConnectionsRuntimeAuthority }
  if (!globalCell[CELL]) Object.defineProperty(globalCell, CELL, { value: new CodevalancheConnectionsRuntimeAuthority(), configurable: false })
  return globalCell[CELL]!
}
