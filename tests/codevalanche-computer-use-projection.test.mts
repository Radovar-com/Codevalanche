import assert from "node:assert/strict"
import test from "node:test"
import type { CodevalancheComputerUseObservation, CodevalancheComputerUseSession } from "../lib/desktop/codevalancheDesktopComputerUseProtocol.ts"
import { createComputerUseProjectionStore, projectComputerUseSnapshot } from "../lib/desktop/computerUseProjection.ts"

function snapshot(seq = 1, epoch = 1, state = "active") {
  return {
    authority: { seq, authorityEpoch: epoch, preferenceEnabled: true, appliedState: state,
      pendingAdmissions: 0, pendingApprovals: 0, inFlightEffects: 0, stopError: null as string | null },
    activeSession: { id: "session-A", runId: "run-A", turnId: "turn-A", startedAtMs: 0,
      target: { id: "window-A", appId: "app-A", title: "Receiver", controlTier: "full" as const,
        bounds: { x: 0, y: 0, width: 100, height: 80 }, scaleFactor: 1 } } as CodevalancheComputerUseSession | null,
    latestObservation: { id: `obs-${seq}`, targetId: "window-A", capturedAtMs: 1_000,
      screenshot: { id: "shot-A", mimeType: "image/png" as const, dataBase64: "cG5n", width: 100, height: 80, originX: 0, originY: 0, scaleFactor: 1 },
      accessibility: { tree: "never expose AX in preview", focusedElement: null, selectedText: null } } as CodevalancheComputerUseObservation | null,
  }
}
function fixture() {
  let current = snapshot()
  let reads = 0
  let callback: ((authority: { seq: number; authorityEpoch: number }) => void) | null = null
  let retired: ((authority: { seq: number; authorityEpoch: number }) => void) | null = null
  let afterSeq: number | undefined
  let fail = false
  const source = {
    readSnapshot() { reads++; if (fail) throw new Error("fixture unavailable"); return current },
    subscribeAuthority(listener: NonNullable<typeof callback>, cursor?: number) {
      afterSeq = cursor; callback = listener; retired = listener
      return () => { callback = null }
    },
  }
  return { source, set: (value: typeof current) => { current = value }, emit: (event: { seq: number; authorityEpoch: number } = current.authority) => callback?.(event),
    old: () => retired?.(current.authority), reads: () => reads, cursor: () => afterSeq, fail: () => { fail = true } }
}

test("projection reads and subscribes on the same source with its initial cursor", () => {
  const f = fixture(); const store = createComputerUseProjectionStore(f.source, { now: () => 31_000 })
  assert.equal(f.cursor(), 1)
  f.set(snapshot(2)); f.emit()
  const view = store.readSnapshot()
  assert.equal(view.authority?.seq, 2)
  assert.equal(view.observation?.observationId, "obs-2")
  assert.equal(view.observation?.ageMs, 30_000)
  assert.equal(view.observation?.accessibility, null)
  assert.equal(view.sessionId, "session-A")
  assert.equal(f.reads(), 2)
  store.dispose()
})

test("saved Off is distinct from unknown native Stop and retains its warning", () => {
  const input = snapshot(3, 1, "unknown")
  input.authority.preferenceEnabled = false; input.authority.stopError = "stop_timeout"
  const result = projectComputerUseSnapshot(input)
  assert.equal(result.sessionState, "unknown")
  assert.equal(result.terminal, false)
  assert.equal(result.stopWarning, "stop_timeout")
})

test("terminal projection needs canonical stopped, no session, no work and no stop error", () => {
  const input = snapshot(4, 1, "stopped"); input.activeSession = null; input.latestObservation = null
  assert.equal(projectComputerUseSnapshot(input).terminal, true)
  for (const field of ["pendingAdmissions", "pendingApprovals", "inFlightEffects"] as const) {
    assert.equal(projectComputerUseSnapshot({ ...input, authority: { ...input.authority, [field]: 1 } }).terminal, false)
  }
  assert.equal(projectComputerUseSnapshot({ ...input, authority: { ...input.authority, stopError: "failed" } }).terminal, false)
  assert.equal(projectComputerUseSnapshot(snapshot(4, 1, "stopped")).terminal, false)
  assert.equal(projectComputerUseSnapshot({ activeSession: null, latestObservation: null }).terminal, false)
})

test("duplicate and stale epochs cannot replace the displayed observation", () => {
  const f = fixture(); const store = createComputerUseProjectionStore(f.source)
  f.set(snapshot(5, 2)); f.emit()
  f.set(snapshot(999, 1)); f.emit()
  assert.equal(store.readSnapshot().authority?.authorityEpoch, 2)
  assert.equal(store.readSnapshot().observation?.observationId, "obs-5")
  f.set(snapshot(4, 2)); f.emit()
  assert.equal(store.readSnapshot().authority?.seq, 5)
  f.set(snapshot(0, 3)); f.emit()
  assert.equal(store.readSnapshot().authority?.authorityEpoch, 3)
  assert.equal(store.readSnapshot().authority?.seq, 0)
  store.dispose()
})

test("an event newer than readSnapshot cannot lend its cursor to stale image data", () => {
  const f = fixture(); const store = createComputerUseProjectionStore(f.source)
  f.set(snapshot(2)); f.emit({ seq: 3, authorityEpoch: 1 })
  assert.equal(store.readSnapshot().authority?.seq, 1)
  f.set(snapshot(3)); f.emit()
  assert.equal(store.readSnapshot().authority?.seq, 3)
  store.dispose()
})

test("disposed generation ignores retained callbacks without another source read", () => {
  const f = fixture(); const store = createComputerUseProjectionStore(f.source)
  let delivered = 0; store.subscribe(() => delivered++)
  store.dispose(); const reads = f.reads(); const deliveries = delivered
  f.set(snapshot(20)); f.old()
  assert.equal(f.reads(), reads); assert.equal(delivered, deliveries)
})

test("reentrant consumers receive increasing seq, never newer then older", () => {
  const f = fixture(); const store = createComputerUseProjectionStore(f.source)
  const seen: number[] = []
  store.subscribe(value => { if (value.authority?.seq === 2) { f.set(snapshot(3)); f.emit() } })
  store.subscribe(value => seen.push(value.authority!.seq))
  f.set(snapshot(2)); f.emit()
  assert.deepEqual(seen, [1, 2, 3])
  store.dispose()
})

test("failed reconciliation preserves Stop warning and cannot claim a terminal state", () => {
  const f = fixture(); const input = snapshot(2, 1, "unknown"); input.authority.stopError = "stop_failed"
  f.set(input); const store = createComputerUseProjectionStore(f.source)
  f.fail(); store.reconcile()
  assert.equal(store.readSnapshot().terminal, false)
  assert.equal(store.readSnapshot().imageAvailability, "unavailable")
  assert.equal(store.readSnapshot().stopWarning, "stop_failed")
  store.dispose()
})

test("an object impersonating a state string cannot become canonical UI state", () => {
  const input = snapshot()
  input.authority.appliedState = { toString: () => "active" } as unknown as string
  const result = projectComputerUseSnapshot(input)
  assert.equal(result.authority, null)
  assert.equal(result.sessionState, "unknown")
  assert.equal(result.imageAvailability, "unavailable")
})
