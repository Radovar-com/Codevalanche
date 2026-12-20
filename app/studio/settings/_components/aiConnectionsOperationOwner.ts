import type { AiConnectionId, AiConnectionsOperation, AiConnectionsResult } from "./aiConnectionsUiContracts.ts"
import { createCodevalancheSettingsMessage as message, type CodevalancheSettingsMessage } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"

/** Controller-owned callbacks contain only the exact operation's safe recovery intent. */
export type AiConnectionsOwnedCompletion = Omit<AiConnectionsResult, "operationId"> & Readonly<{
  reconcile?: () => Promise<AiConnectionsOwnedCompletion>
  cancel?: () => Promise<AiConnectionsOwnedCompletion>
  retryOwned?: () => Promise<AiConnectionsOwnedCompletion>
  pendingMessage?: CodevalancheSettingsMessage
  phase?: "waiting" | "pending"
  /** Private, validated controller receipt; never part of a public operation/result. */
  connectionEffect?: "retire_api" | "retire_managed" | "reattach_managed"
  catalogContextChanged?: true
}>
type Owned = {
  operationId: string; connectionId: AiConnectionId | null; offerId?: string; recovery: boolean
  order: number; allowReattach: boolean; catalogNotified?: boolean
  completion?: AiConnectionsOwnedCompletion
  running?: Promise<AiConnectionsResult>
  observation?: {
    invoke: () => Promise<AiConnectionsOwnedCompletion>
    input: OperationInput
    timer: ReturnType<typeof setTimeout>
    expired: Promise<AiConnectionsResult>
    finish: (result: AiConnectionsResult) => void
  }
}
type OperationInput = { connectionId?: AiConnectionId | null; offerId?: string; allowPendingRecovery?: boolean; allowReattach?: boolean }
const pendingMessage = () => message("settings.aiConnections.operationPending")

/** Owns safe operation metadata across navigation. Unknown effects are never replayed. */
export class AiConnectionsOperationOwner {
  readonly #refresh: () => Promise<boolean>
  readonly #isAvailable: () => boolean
  readonly #onCommittedCatalogContextChanged?: () => void
  readonly #operations = new Map<string, AiConnectionsOperation>()
  readonly #owned = new Map<string, Owned>()
  readonly #busy = new Map<string, string>()
  readonly #latest = new Map<AiConnectionId, string>()
  readonly #retired = new Map<AiConnectionId, { order: number; kind: "api" | "managed" }>()
  readonly #reattached = new Map<AiConnectionId, number>()
  readonly #orders = new Map<AiConnectionId, number>()
  #sequence = 0
  readonly #listeners = new Set<() => void>()
  #timer: ReturnType<typeof setTimeout> | null = null
  #polling = false
  #snapshot: readonly AiConnectionsOperation[] = Object.freeze([])
  constructor(refresh: () => Promise<boolean>, isAvailable: () => boolean = () => true, onCommittedCatalogContextChanged?: () => void) {
    this.#refresh = refresh; this.#isAvailable = isAvailable; this.#onCommittedCatalogContextChanged = onCommittedCatalogContextChanged
  }
  isAvailable = (): boolean => { try { return this.#isAvailable() } catch { return false } }
  refreshAvailability(): void { this.#publish() }
  read = (): readonly AiConnectionsOperation[] => this.#snapshot
  subscribe = (listener: () => void): (() => void) => { this.#listeners.add(listener); return () => this.#listeners.delete(listener) }
  retireConnection(connectionId: AiConnectionId): void {
    // Compatibility for existing private callers. Product controllers use ordered completion markers.
    const latest = this.#owned.get(this.#latest.get(connectionId) ?? "")
    this.#retire(connectionId, latest?.recovery ? latest.order : ++this.#sequence, "api")
  }
  #isRetired(connectionId: AiConnectionId): boolean {
    const retired = this.#retired.get(connectionId)
    return !!retired && retired.order >= (this.#reattached.get(connectionId) ?? -1)
  }
  #retire(connectionId: AiConnectionId, order: number, kind: "api" | "managed"): void {
    if (order < (this.#orders.get(connectionId) ?? -1)) return
    const previous = this.#retired.get(connectionId)
    this.#retired.set(connectionId, { order, kind: previous?.kind === "api" ? "api" : kind })
    this.#orders.set(connectionId, order)
    for (const [operationId, operation] of this.#operations) if (operation.connectionId === connectionId) {
      const owned = this.#owned.get(operationId)
      if (owned && owned.order >= order) continue
      this.#operations.delete(operationId)
      // The confirming delete still owns its feed publication; older attempts never do.
      if (!(this.#owned.get(operationId)?.recovery && this.#latest.get(connectionId) === operationId)) {
        if (owned?.observation) { clearTimeout(owned.observation.timer); owned.observation.finish(this.#cancelled(owned)) }
        this.#owned.delete(operationId)
        for (const [key, busyId] of this.#busy) if (busyId === operationId) this.#busy.delete(key)
      }
    }
    this.#publish()
  }
  #publish() {
    this.#snapshot = Object.freeze([...this.#operations.values()])
    this.#schedule()
    for (const listener of this.#listeners) listener()
  }
  #schedule() {
    const hasReaders = this.isAvailable() && [...this.#owned.values()].some(owned => owned.completion?.reconcile)
    if (!hasReaders && this.#timer) { clearTimeout(this.#timer); this.#timer = null }
    if (!hasReaders || this.#timer || this.#polling) return
    this.#timer = setTimeout(() => {
      this.#timer = null; this.#polling = true
      const reads = [...this.#owned.values()].filter(owned => owned.completion?.reconcile)
        .map(owned => this.#resume(owned, "reconcile"))
      void Promise.allSettled(reads).finally(() => { this.#polling = false; this.#schedule() })
    }, 5_000)
    // Browser timers have no unref; pending metadata must not keep a Node host alive.
    ;(this.#timer as unknown as { unref?: () => void }).unref?.()
  }
  #public(owned: Owned, result: Omit<AiConnectionsResult, "operationId">): AiConnectionsResult {
    return { state: result.state, connectionId: result.connectionId, operationId: owned.operationId,
      ...(result.message ? { message: result.message } : {}) }
  }
  #cancelled(owned: Owned): AiConnectionsResult { return this.#public(owned, { state: "cancelled", connectionId: owned.connectionId }) }
  #current(owned: Owned): boolean {
    return this.isAvailable() && this.#owned.get(owned.operationId) === owned && (!owned.connectionId
      || owned.order >= (this.#orders.get(owned.connectionId) ?? -1) && (!this.#isRetired(owned.connectionId) || owned.recovery))
  }
  #drop(owned: Owned): AiConnectionsResult {
    if (this.#owned.get(owned.operationId) !== owned) return this.#cancelled(owned)
    if (owned.observation) { clearTimeout(owned.observation.timer); owned.observation.finish(this.#cancelled(owned)) }
    this.#owned.delete(owned.operationId); this.#operations.delete(owned.operationId)
    for (const [key, value] of this.#busy) if (value === owned.operationId) this.#busy.delete(key)
    this.#publish(); return this.#cancelled(owned)
  }
  #inactive(owned: Owned, result: AiConnectionsOwnedCompletion): AiConnectionsResult {
    // Retain only documented safe completion metadata. Never retain an arbitrary controller result or invoke closure.
    const safe: AiConnectionsOwnedCompletion = { state: result.state, connectionId: result.connectionId, message: result.message,
      connectionEffect: result.connectionEffect, catalogContextChanged: result.catalogContextChanged, phase: result.phase, pendingMessage: result.pendingMessage,
      reconcile: result.reconcile, cancel: result.cancel, retryOwned: result.retryOwned }
    owned.completion = { state: "pending", connectionId: owned.connectionId, reconcile: async () => safe }
    return this.#public(owned, { state: "pending", connectionId: owned.connectionId, message: pendingMessage() })
  }
  #pending(owned: Owned, result: AiConnectionsOwnedCompletion): AiConnectionsResult {
    if (!this.isAvailable()) return this.#inactive(owned, result)
    if (!this.#current(owned)) return this.#owned.get(owned.operationId) === owned ? this.#drop(owned) : this.#cancelled(owned)
    const previous = owned.completion
    // Keep only documented safe metadata. Never spread arbitrary controller output into public state.
    owned.completion = { state: "pending", connectionId: owned.connectionId,
      phase: result.phase ?? previous?.phase ?? "pending",
      pendingMessage: result.pendingMessage ?? previous?.pendingMessage,
      reconcile: Object.hasOwn(result, "reconcile") ? result.reconcile : previous?.reconcile ?? owned.observation?.invoke,
      cancel: Object.hasOwn(result, "cancel") ? result.cancel : previous?.cancel,
      retryOwned: result.retryOwned ?? previous?.retryOwned ?? owned.observation?.invoke }
    const safeMessage = result.pendingMessage ?? previous?.pendingMessage ?? result.message ?? pendingMessage()
    this.#operations.set(owned.operationId, { operationId: owned.operationId, connectionId: owned.connectionId,
      ...(owned.offerId ? { offerId: owned.offerId } : {}), phase: owned.completion.phase!, message: safeMessage,
      retry: () => this.#resume(owned, "retry"),
      ...(owned.completion.cancel ? { cancel: () => this.#resume(owned, "cancel") } : {}) })
    this.#publish()
    return this.#public(owned, { state: "pending", connectionId: owned.connectionId, message: safeMessage })
  }
  async #apply(owned: Owned, result: AiConnectionsOwnedCompletion): Promise<AiConnectionsResult> {
    if (this.#owned.get(owned.operationId) !== owned) return this.#cancelled(owned)
    if (!this.isAvailable()) return this.#inactive(owned, result)
    if (owned.connectionId && result.connectionId && result.connectionId !== owned.connectionId) return this.#pending(owned, { state: "pending", connectionId: owned.connectionId })
    const connectionId = result.connectionId ?? owned.connectionId
    if (connectionId && owned.order < (this.#orders.get(connectionId) ?? -1)) return this.#drop(owned)
    if (connectionId && result.connectionEffect === "reattach_managed" && owned.allowReattach) {
      const retired = this.#retired.get(connectionId)
      if (retired?.kind === "api" || retired && owned.order <= retired.order) return this.#drop(owned)
      this.#reattached.set(connectionId, owned.order)
    }
    owned.connectionId = result.connectionId ?? owned.connectionId
    if (owned.connectionId && this.#isRetired(owned.connectionId) && !owned.recovery) return this.#drop(owned)
    if (owned.connectionId) { this.#orders.set(owned.connectionId, owned.order); this.#latest.set(owned.connectionId, owned.operationId) }
    if (result.state === "completed" && owned.connectionId && (result.connectionEffect === "retire_api" || result.connectionEffect === "retire_managed"))
      this.#retire(owned.connectionId, owned.order, result.connectionEffect === "retire_api" ? "api" : "managed")
    if (result.state === "pending") return this.#pending(owned, result)
    if (result.state === "completed") {
      const published = await this.#refresh().catch(() => false)
      if (!this.isAvailable()) return this.#inactive(owned, result)
      if (!this.#current(owned)) return this.#drop(owned)
      if (!published) {
        const completed = { state: result.state, connectionId: result.connectionId, message: result.message, connectionEffect: result.connectionEffect, catalogContextChanged: result.catalogContextChanged }
        owned.completion = undefined
        return this.#pending(owned, { state: "pending", connectionId: owned.connectionId,
          reconcile: async () => completed })
      }
      if (result.catalogContextChanged && !owned.catalogNotified) {
        owned.catalogNotified = true
        try { this.#onCommittedCatalogContextChanged?.() } catch { /* Catalog recovery cannot revoke a committed writer receipt. */ }
      }
      this.#operations.delete(owned.operationId)
    } else {
      // A failed probe may have replaced a previous authentication/catalog receipt.
      // Failure does not imply rollback, so reread without replaying the action.
      await this.#refresh().catch(() => false)
      if (!this.isAvailable()) return this.#inactive(owned, result)
      if (!this.#current(owned)) return this.#drop(owned)
      this.#operations.set(owned.operationId, { operationId: owned.operationId, connectionId: owned.connectionId,
        ...(owned.offerId ? { offerId: owned.offerId } : {}),
        phase: result.state, message: result.message ?? message(result.state === "cancelled" ? "settings.aiConnections.cancelled" : "settings.aiConnections.operationFailed"),
        ...(owned.observation ? { retry: () => this.observe(owned.observation!.input, owned.observation!.invoke) } : {}) })
    }
    if (owned.observation) clearTimeout(owned.observation.timer)
    this.#owned.delete(owned.operationId); this.#publish()
    return this.#public(owned, result)
  }
  #resume(owned: Owned, action: "retry" | "cancel" | "reconcile"): Promise<AiConnectionsResult> {
    if (!this.isAvailable()) return Promise.resolve(this.#public(owned, { state: "pending", connectionId: owned.connectionId, message: pendingMessage() }))
    if (!this.#current(owned)) return Promise.resolve(this.#cancelled(owned))
    if (owned.running) return action === "cancel" ? owned.running.then(() => this.#resume(owned, action)) : owned.running
    if (owned.observation && action === "retry") {
      this.#operations.set(owned.operationId, { operationId: owned.operationId, connectionId: owned.connectionId,
        ...(owned.offerId ? { offerId: owned.offerId } : {}), phase: "working", message: message("settings.aiConnections.working") })
      this.#publish()
    }
    const callback = action === "retry" ? owned.completion?.retryOwned ?? owned.completion?.reconcile : owned.completion?.[action]
    const attempt = (async () => {
      try {
        if (callback) {
          const result = await callback()
          return action === "cancel" && result.state === "failed"
            ? this.#pending(owned, { state: "pending", connectionId: owned.connectionId }) : await this.#apply(owned, result)
        }
        await this.#refresh().catch(() => false)
        return this.#pending(owned, { state: "pending", connectionId: owned.connectionId })
      } catch { return owned.observation ? this.#apply(owned, { state: "failed", connectionId: owned.connectionId })
        : this.#pending(owned, { state: "pending", connectionId: owned.connectionId }) }
    })()
    const running = owned.observation ? Promise.race([attempt, owned.observation.expired]) : attempt
    owned.running = running
    void running.finally(() => { if (owned.running === running) owned.running = undefined })
    return running
  }
  /** A read-only check has no uncertain credential writer to retain after its deadline. */
  observe(input: OperationInput, invoke: () => Promise<AiConnectionsOwnedCompletion>): Promise<AiConnectionsResult> {
    return this.#run(input, invoke, true)
  }
  run(input: OperationInput, invoke: () => Promise<AiConnectionsOwnedCompletion>): Promise<AiConnectionsResult> {
    return this.#run(input, invoke, false)
  }
  async #run(input: OperationInput, invoke: () => Promise<AiConnectionsOwnedCompletion>, observation: boolean): Promise<AiConnectionsResult> {
    if (!this.isAvailable()) return { state: "pending", connectionId: input.connectionId ?? null, operationId: globalThis.crypto.randomUUID(), message: pendingMessage() }
    if (input.connectionId && this.#isRetired(input.connectionId) && !input.allowPendingRecovery)
      return { state: "cancelled", connectionId: input.connectionId, operationId: globalThis.crypto.randomUUID() }
    const key = input.connectionId ?? `offer:${input.offerId ?? "configuration"}`
    const pending = this.#snapshot.find(operation => (operation.phase === "pending" || operation.phase === "waiting") && (input.connectionId
      ? operation.connectionId === input.connectionId : operation.offerId === input.offerId))
    if (pending && !input.allowPendingRecovery) return { state: "pending", connectionId: pending.connectionId, operationId: pending.operationId, message: pending.message }
    const existingId = this.#busy.get(key)
    if (existingId) return { state: "pending", connectionId: input.connectionId ?? null, operationId: existingId, message: message("settings.aiConnections.working") }
    for (const [oldId, operation] of this.#operations) {
      if ((operation.phase === "failed" || operation.phase === "cancelled") && (input.connectionId
        ? operation.connectionId === input.connectionId : operation.offerId === input.offerId)) this.#operations.delete(oldId)
    }
    const operationId = globalThis.crypto.randomUUID()
    const owned: Owned = { operationId, connectionId: input.connectionId ?? null, offerId: input.offerId, recovery: input.allowPendingRecovery === true,
      order: ++this.#sequence, allowReattach: input.allowReattach === true }
    if (observation) {
      let expire!: (result: AiConnectionsResult) => void
      const expired = new Promise<AiConnectionsResult>(resolve => { expire = resolve })
      const timer = setTimeout(() => {
        if (this.#owned.get(operationId) !== owned) return
        if (!this.#current(owned)) { expire(this.#drop(owned)); return }
        const result = { state: "failed" as const, connectionId: owned.connectionId,
          message: message("settings.aiConnections.operationTimedOut") }
        this.#owned.delete(operationId)
        if (this.#busy.get(key) === operationId) this.#busy.delete(key)
        this.#operations.set(operationId, { operationId, connectionId: owned.connectionId,
          ...(owned.offerId ? { offerId: owned.offerId } : {}), phase: "failed", message: result.message,
          retry: () => this.observe(input, invoke) })
        this.#publish(); expire(this.#public(owned, result))
      }, 20_000)
      owned.observation = { input, invoke, timer, expired, finish: expire }
    }
    if (input.connectionId) { this.#latest.set(input.connectionId, operationId); this.#orders.set(input.connectionId, owned.order) }
    this.#busy.set(key, operationId); this.#owned.set(operationId, owned)
    this.#operations.set(operationId, { operationId, connectionId: owned.connectionId, ...(input.offerId ? { offerId: input.offerId } : {}),
      phase: "working", message: message("settings.aiConnections.working") }); this.#publish()
    const attempt = (async () => {
      try { return await this.#apply(owned, await invoke()) }
      catch { return observation ? this.#apply(owned, { state: "failed", connectionId: owned.connectionId })
        : this.#pending(owned, { state: "pending", connectionId: owned.connectionId }) }
    })()
    try { return await (owned.observation ? Promise.race([attempt, owned.observation.expired]) : attempt) }
    finally { if (this.#busy.get(key) === operationId) this.#busy.delete(key) }
  }
}
