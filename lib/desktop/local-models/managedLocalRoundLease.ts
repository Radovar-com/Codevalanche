import type { ManagedLocalInstanceBinding } from "./codexCliManagedLocalInstance.ts"
import { createHash, randomUUID } from "node:crypto"
import { isVerifiedCodevalancheProjectsInput } from "../../projects/codevalancheProjectsInputOrigin.ts"

/** L3 234f5cd60: the header is the existing native instance binding, unchanged.
 * The control owner supplies the authenticated RPC adapter; there is no TS
 * lease registry, planner, TTL or guessed HTTP route in this module. */
export type ManagedLocalRoundLeaseTransport = {
  acquire(input: { modelTag: string; roundId: string; acquisitionId: string; bindingHeader: string; signal: AbortSignal }): Promise<{ token: string; binding: ManagedLocalInstanceBinding; modelId?: string; artifactSha256?: string }>
  release(input: { token?: string; acquisitionId: string; roundId: string; bindingHeader: string }): Promise<void>
}
export type ManagedLocalRoundRelease = { state: "released" } | { state: "release_unknown"; code: "local_round_lease_release_unknown" }
export type ManagedLocalRoundRequestAuthority = Readonly<{ contract: "v1"; acquisitionId: string; leaseToken: string; binding: ManagedLocalInstanceBinding; roundId: string; modelTag: string }>
export type ManagedLocalRoundLease = { readonly binding: ManagedLocalInstanceBinding; readonly requestAuthority: ManagedLocalRoundRequestAuthority; readonly modelId?: string; readonly artifactSha256?: string; release(): Promise<ManagedLocalRoundRelease> }
export class ManagedLocalRoundLeaseTransportError extends Error {
  readonly code: string
  constructor(code: string) { super(code); this.code = code }
}

const sameBinding = (a: ManagedLocalInstanceBinding, b: ManagedLocalInstanceBinding | undefined) => b !== undefined
  && a.engineGeneration === b.engineGeneration && a.modelGeneration === b.modelGeneration
  && a.planVersion === b.planVersion && a.contextWindowTokens === b.contextWindowTokens

/** Reuse the existing native registry key for one admitted Projects operation. */
export function readCodevalancheProjectsLocalRoundAcquisitionId(candidate: { runId: string | null | undefined; input: unknown }): string | undefined {
  if (!candidate.runId || !isVerifiedCodevalancheProjectsInput({ runId: candidate.runId, input: candidate.input })) return undefined
  const marker = (candidate.input as { projectsInput: { operationId: string } }).projectsInput
  const digest = createHash("sha256").update(JSON.stringify(["projects-local-round:v1", marker.operationId, candidate.runId])).digest("hex")
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`
}

export async function retainManagedLocalRoundLease(input: {
  transport: ManagedLocalRoundLeaseTransport; modelTag: string; roundId: string
  binding: ManagedLocalInstanceBinding; signal: AbortSignal
  acquisitionId?: string
  onRelease?: (outcome: ManagedLocalRoundRelease) => void
}): Promise<ManagedLocalRoundLease> {
  const { signal, onRelease } = input
  const modelTag = input.modelTag, roundId = input.roundId
  const acquire = input.transport.acquire.bind(input.transport), releaseTransport = input.transport.release.bind(input.transport)
  signal.throwIfAborted()
  if (!modelTag.trim() || !roundId.trim()) throw new ManagedLocalRoundLeaseTransportError("local_round_lease_identity_required")
  const binding = Object.freeze({ ...input.binding })
  const bindingHeader = JSON.stringify(binding)
  const acquisitionId = input.acquisitionId ?? randomUUID()
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(acquisitionId)) {
    throw new ManagedLocalRoundLeaseTransportError("local_round_lease_identity_required")
  }
  let token: string | undefined, released: Promise<ManagedLocalRoundRelease> | undefined
  const release = () => released ??= Promise.resolve().then(() => releaseTransport({ token, acquisitionId, roundId, bindingHeader }))
    .then(() => ({ state: "released" as const }), () => ({ state: "release_unknown" as const, code: "local_round_lease_release_unknown" as const }))
    .then(outcome => { try { onRelease?.(outcome) } catch { /* diagnostic only */ } return outcome })
  let onAbort!: () => void
  const stopped = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("local_round_lease_cancelled"))
    signal.addEventListener("abort", onAbort, { once: true })
  })
  const acquired = Promise.resolve().then(() => {
    signal.throwIfAborted()
    return acquire({ modelTag, roundId, acquisitionId, bindingHeader, signal })
  }).then(async claim => {
    const claimedToken = claim?.token
    if (typeof claimedToken !== "string" || !/^[\x21-\x7e]{1,4096}$/u.test(claimedToken)) throw new ManagedLocalRoundLeaseTransportError("local_round_lease_acquisition_unknown")
    token = claimedToken
    // A noncooperating transport can still return a known token after Stop.
    // Release it, never turn the late acknowledgement into a resumed run.
    if (signal.aborted) { await release(); signal.throwIfAborted() }
    if (!sameBinding(binding, claim.binding)) { await release(); throw new ManagedLocalRoundLeaseTransportError("local_round_lease_binding_mismatch") }
    const requestAuthority = Object.freeze({ contract: "v1" as const, acquisitionId, leaseToken: token, binding, roundId, modelTag })
    return { binding, requestAuthority, modelId: claim.modelId, artifactSha256: claim.artifactSha256, release }
  }, error => {
    if (signal.aborted) signal.throwIfAborted()
    if (error instanceof ManagedLocalRoundLeaseTransportError) throw error
    // A lost acknowledgement does not prove that the server acquired nothing.
    // No automatic retry or reacquisition of this uncertain operation.
    throw new ManagedLocalRoundLeaseTransportError("local_round_lease_acquisition_unknown")
  })
  try { return await Promise.race([acquired, stopped]) }
  catch (error) { await release(); throw error }
  finally { signal.removeEventListener("abort", onAbort) }
}
