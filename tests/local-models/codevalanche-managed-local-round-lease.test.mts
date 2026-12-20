import assert from "node:assert/strict"
import test from "node:test"
import { retainManagedLocalRoundLease, type ManagedLocalRoundLeaseTransport } from "../../lib/desktop/local-models/managedLocalRoundLease.ts"
import { registerCodevalancheProjectsInputProof } from "../../lib/projects/codevalancheProjectsInputOrigin.ts"

const binding = { engineGeneration: 3, modelGeneration: 8, planVersion: "a".repeat(64), contextWindowTokens: 32768 }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes }); return { promise, resolve } }
function fixture() {
  const calls: unknown[] = []
  const transport: ManagedLocalRoundLeaseTransport = {
    acquire: async input => { calls.push({ acquire: input }); return { token: "fixture-opaque-token", binding } },
    release: async input => { calls.push({ release: input }) },
  }
  return { calls, transport }
}

test("a round retains exact native binding and releases once, independently of request gaps", async () => {
  const { calls, transport } = fixture()
  const lease = await retainManagedLocalRoundLease({ transport, modelTag: "exact:fixture", roundId: "opaque-round", binding, signal: new AbortController().signal })
  assert.equal((calls[0] as any).acquire.bindingHeader, JSON.stringify(binding))
  assert.equal((calls[0] as any).acquire.modelTag, "exact:fixture")
  assert.equal((calls[0] as any).acquire.roundId, "opaque-round")
  await Promise.resolve()
  assert.equal(calls.length, 1, "between requests the run still owns its lease")
  const outcomes = await Promise.all([lease.release(), lease.release()])
  assert.deepEqual(outcomes, [{ state: "released" }, { state: "released" }])
  assert.equal(calls.length, 2)
  assert.equal((calls[1] as any).release.token, "fixture-opaque-token")
  assert.equal((calls[1] as any).release.roundId, "opaque-round")
})

test("Stop before acquisition never calls the native transport", async () => {
  const { calls, transport } = fixture(), controller = new AbortController()
  controller.abort(new Error("stopped"))
  await assert.rejects(retainManagedLocalRoundLease({ transport, modelTag: "fixture", roundId: "round", binding, signal: controller.signal }), /stopped/)
  assert.equal(calls.length, 0)
})

test("Stop during a noncooperating acquisition settles promptly and releases a late known token", { timeout: 1000 }, async () => {
  const acquired = deferred<{ token: string; binding: typeof binding }>()
  const released = deferred<void>(), started = deferred<void>(), controller = new AbortController()
  const transport: ManagedLocalRoundLeaseTransport = { acquire: () => { started.resolve(); return acquired.promise }, release: async () => { released.resolve() } }
  const pending = retainManagedLocalRoundLease({ transport, modelTag: "fixture", roundId: "round", binding, signal: controller.signal })
  await started.promise
  controller.abort(new Error("stopped"))
  await assert.rejects(pending, /stopped/)
  acquired.resolve({ token: "late-known-token", binding })
  await released.promise
})

test("a response cannot replace the bound plan and its returned claim is released", async () => {
  const { calls, transport } = fixture()
  transport.acquire = async () => ({ token: "mismatched", binding: { ...binding, modelGeneration: 9 } })
  await assert.rejects(retainManagedLocalRoundLease({ transport, modelTag: "fixture", roundId: "round", binding, signal: new AbortController().signal }), /binding_mismatch/)
  assert.equal(calls.length, 1)
  assert.equal((calls[0] as any).release.token, "mismatched")
})

test("an unknown acquisition is never retried or presented as no native claim", async () => {
  let acquires = 0
  const transport: ManagedLocalRoundLeaseTransport = { acquire: async () => { acquires++; throw new Error("lost ack with private details") }, release: async () => {} }
  await assert.rejects(retainManagedLocalRoundLease({ transport, modelTag: "fixture", roundId: "round", binding, signal: new AbortController().signal }), error => {
    assert.equal((error as Error).message, "local_round_lease_acquisition_unknown"); return true
  })
  assert.equal(acquires, 1)
})

test("a lost release acknowledgement stays unknown without overriding the completed task", async () => {
  let releases = 0
  const transport: ManagedLocalRoundLeaseTransport = { acquire: async () => ({ token: "token", binding }), release: async () => { releases++; throw new Error("private detail") } }
  const lease = await retainManagedLocalRoundLease({ transport, modelTag: "fixture", roundId: "round", binding, signal: new AbortController().signal })
  assert.deepEqual(await lease.release(), { state: "release_unknown", code: "local_round_lease_release_unknown" })
  assert.deepEqual(await lease.release(), { state: "release_unknown", code: "local_round_lease_release_unknown" })
  assert.equal(releases, 1)
})

test("a synchronous transport release failure is also unknown and cannot replay", async () => {
  let releases = 0
  const transport: ManagedLocalRoundLeaseTransport = { acquire: async () => ({ token: "token", binding }), release() { releases++; throw new Error("sync native error") } }
  const lease = await retainManagedLocalRoundLease({ transport, modelTag: "fixture", roundId: "round", binding, signal: new AbortController().signal })
  assert.deepEqual(await lease.release(), { state: "release_unknown", code: "local_round_lease_release_unknown" })
  assert.deepEqual(await lease.release(), { state: "release_unknown", code: "local_round_lease_release_unknown" })
  assert.equal(releases, 1)
})

test("an asynchronous acquisition cannot change the original binding by mutating its input", async () => {
  const requestBinding = { ...binding }, started = deferred<void>(), acquired = deferred<{ token: string; binding: typeof binding }>()
  const transport: ManagedLocalRoundLeaseTransport = { acquire: () => { started.resolve(); return acquired.promise }, release: async () => {} }
  const pending = retainManagedLocalRoundLease({ transport, modelTag: "fixture", roundId: "round", binding: requestBinding, signal: new AbortController().signal })
  await started.promise
  requestBinding.contextWindowTokens = 65536
  acquired.resolve({ token: "token", binding: { ...binding } })
  const lease = await pending
  assert.equal(lease.binding.contextWindowTokens, 32768)
  assert.equal(Object.isFrozen(lease.binding), true)
  await lease.release()
})

test("L1 frozen RPC cancels a lost acquisition acknowledgement by the same preallocated nonce", async () => {
  let acquisitionId = "", releases = 0
  const transport: ManagedLocalRoundLeaseTransport = {
    acquire: async input => { acquisitionId = (input as any).acquisitionId; throw new Error("lost acknowledgement") },
    release: async input => { releases++; assert.equal((input as any).acquisitionId, acquisitionId); assert.equal(input.token, undefined) },
  }
  await assert.rejects(retainManagedLocalRoundLease({ transport, modelTag: "fixture", roundId: "round", binding, signal: new AbortController().signal }), /acquisition_unknown/)
  assert.match(acquisitionId, /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/)
  assert.equal(releases, 1)
})

test("MXT11 an explicit Projects acquisition ID reaches acquire and its unknown-ACK release unchanged", async () => {
  const acquisitionId = "12345678-1234-5678-9234-123456789abc"
  const calls: { action: string; acquisitionId: string }[] = []
  const transport: ManagedLocalRoundLeaseTransport = {
    acquire: async input => { calls.push({ action: "acquire", acquisitionId: input.acquisitionId }); throw new Error("lost acknowledgement") },
    release: async input => { calls.push({ action: "release", acquisitionId: input.acquisitionId }); assert.equal(input.token, undefined) },
  }
  await assert.rejects(retainManagedLocalRoundLease({ transport, modelTag: "fixture", roundId: "round", acquisitionId,
    binding, signal: new AbortController().signal }), /acquisition_unknown/)
  assert.deepEqual(calls, [{ action: "acquire", acquisitionId }, { action: "release", acquisitionId }])
})

test("MXT11 stable local acquisition identity requires the actual run-scoped Projects verifier", async t => {
  const api = await import("../../lib/desktop/local-models/managedLocalRoundLease.ts")
  assert.equal(typeof api.readCodevalancheProjectsLocalRoundAcquisitionId, "function")
  const marker = { v: 1 as const, operationId: "lease-operation", effectId: "effect", assignmentId: "assignment", assignmentRevision: 1,
    controllerTerm: 1, recipientGeneration: 1, planHash: "a".repeat(64), tenantId: "tenant", principalId: "owner", projectId: "project",
    sourceRunId: "coordinator-run", targetSnapshotRef: "target", threadId: "worker" }
  const input = { workspaceRoot: "C:/contained", prompt: "Inspect an artifact", projectsInput: marker }
  const read = (runId = "projects-local-run", value: unknown = input) => api.readCodevalancheProjectsLocalRoundAcquisitionId({ runId, input: value })
  assert.equal(read(), undefined, "a model-supplied marker cannot select a reusable acquisition identity")
  let current = true
  t.after(registerCodevalancheProjectsInputProof({ runId: "projects-local-run", marker,
    verify: candidate => current && candidate.runId === "projects-local-run" && candidate.input.prompt === input.prompt }))
  const id = read()
  assert.match(id!, /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u)
  assert.equal(read("projects-local-run", structuredClone(input)), id)
  assert.equal(read("foreign-run"), undefined)
  assert.equal(read("projects-local-run", { ...input, projectsInput: { ...marker, operationId: "forged-operation" } }), undefined)
  current = false
  assert.equal(read(), undefined, "revocation is read from the existing verifier, not a new identity cache")
})

test("legacy local rounds keep fresh random acquisition IDs and an invalid supplied ID never reaches native transport", async () => {
  const f = fixture()
  const input = { transport: f.transport, modelTag: "fixture", roundId: "round", binding, signal: new AbortController().signal }
  const first = await retainManagedLocalRoundLease(input), second = await retainManagedLocalRoundLease(input)
  assert.notEqual(first.requestAuthority.acquisitionId, second.requestAuthority.acquisitionId)
  await first.release(); await second.release()
  const before = f.calls.length
  await assert.rejects(retainManagedLocalRoundLease({ ...input, acquisitionId: "model-supplied-operation" }), /identity_required/)
  assert.equal(f.calls.length, before)
})
