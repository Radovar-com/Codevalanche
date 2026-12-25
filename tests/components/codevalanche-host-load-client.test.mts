// PC resources (18 Dec 2026): the renderer's side of the shell's watch-only
// host-load sampler — the contract's parser and the lease the page holds.
import assert from "node:assert/strict"
import test from "node:test"

import {
  HOST_LOAD_EVENT,
  HOST_LOAD_RENEW_MS,
  parseHostLoadSnapshot,
  readCodevalancheHostLoadBridge,
  watchCodevalancheHostLoad,
  type CodevalancheHostLoadBridge,
  type HostLoadSnapshot,
} from "../../lib/desktop/codevalancheHostLoad.ts"

const snapshot: HostLoadSnapshot = {
  v: 1,
  sampledAt: 1_797_579_774_635,
  hostName: "pc",
  pressure: {
    overall: "elevated",
    memory: { level: "none", since: null },
    cpu: { level: "elevated", since: 1_797_579_766_518 },
    disk: { level: "none", since: null },
    io: { level: "none", since: null },
  },
  cpu: { usedPercent: 93.9 },
  memory: { availableBytes: 15_871_827_968, totalBytes: 66_201_591_808, commitPercent: 49 },
  drives: [{ mount: "C:\\", freeBytes: 235_230_023_680, totalBytes: 899_387_748_352, usedByCodevalanche: true, level: "none" }],
  heaviest: [{ conversationId: "conv_probe", runId: "run_probe", kind: "agent", label: "Busy probe", cpuPercent: 5.3, memoryBytes: 101_195_776 }],
}

test("the parser takes the contract's snapshot and refuses anything else", () => {
  assert.deepEqual(parseHostLoadSnapshot(snapshot), snapshot)
  assert.equal(parseHostLoadSnapshot({ ...snapshot, v: 2 }), null)
  assert.equal(parseHostLoadSnapshot({ ...snapshot, pressure: { ...snapshot.pressure, cpu: { level: "hot", since: null } } }), null)
  assert.equal(parseHostLoadSnapshot({ ...snapshot, heaviest: [...snapshot.heaviest, ...snapshot.heaviest, ...snapshot.heaviest, ...snapshot.heaviest] }), null)
  assert.equal(parseHostLoadSnapshot({ ...snapshot, heaviest: [{ ...snapshot.heaviest[0], kind: "daemon" }] }), null)
  assert.equal(parseHostLoadSnapshot(null), null)
  assert.equal(HOST_LOAD_EVENT, "codevalanche-desktop:host-load")
})

function fakeBridge() {
  const calls: string[] = []
  let push: ((value: unknown) => void) | null = null
  let unsubscribed = false
  const bridge: CodevalancheHostLoadBridge = {
    watch: async (id) => {
      calls.push(`watch:${id ?? "new"}`)
      return { ok: true, watcherId: id ?? "w1", snapshot }
    },
    unwatch: async (id) => {
      calls.push(`unwatch:${id}`)
      return { ok: true }
    },
    snapshot: async () => ({ ok: true, snapshot }),
    onSnapshot: (callback) => {
      push = callback
      return () => {
        unsubscribed = true
      }
    },
  }
  return { bridge, calls, push: (value: unknown) => push?.(value), unsubscribed: () => unsubscribed }
}

function manualTimers() {
  let due: (() => void) | null = null
  let cleared = false
  const delays: number[] = []
  return {
    schedule: (run: () => void, ms: number) => {
      due = run
      delays.push(ms)
      return () => { if (due === run) { due = null; cleared = true } }
    },
    tick: () => { const run = due; due = null; run?.() },
    cleared: () => cleared,
    delays,
  }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

test("watching takes a lease, renews it, delivers snapshots and gives the lease back", async () => {
  const shell = fakeBridge()
  const clock = manualTimers()
  const seen: HostLoadSnapshot[] = []
  const stop = watchCodevalancheHostLoad(shell.bridge, (s) => seen.push(s), { schedule: clock.schedule })
  await settle()
  assert.deepEqual(shell.calls, ["watch:new"])
  assert.equal(seen.length, 1, "the current snapshot comes first")
  shell.push({ ...snapshot, sampledAt: snapshot.sampledAt + 2_000 })
  shell.push({ garbage: true })
  assert.equal(seen.length, 2, "only a valid snapshot is delivered")
  clock.tick()
  await settle()
  assert.deepEqual(shell.calls, ["watch:new", "watch:w1"], "the renewal keeps the same lease")
  clock.tick()
  await settle()
  assert.deepEqual(shell.calls, ["watch:new", "watch:w1", "watch:w1"], "each renewal books the next one")
  assert.deepEqual(clock.delays, [HOST_LOAD_RENEW_MS, HOST_LOAD_RENEW_MS, HOST_LOAD_RENEW_MS], "one renewal booked at a time, every 10 s")
  stop()
  await settle()
  assert.deepEqual(shell.calls.at(-1), "unwatch:w1")
  assert.ok(shell.unsubscribed() && clock.cleared())
  shell.push(snapshot)
  assert.equal(seen.length, 2, "nothing after stop")
})

test("stopping before the lease answered still gives it back", async () => {
  const shell = fakeBridge()
  const clock = manualTimers()
  const stop = watchCodevalancheHostLoad(shell.bridge, () => assert.fail("no delivery after stop"), { schedule: clock.schedule })
  stop()
  await settle()
  assert.deepEqual(shell.calls, ["watch:new", "unwatch:w1"])
})

test("outside the desktop app there is no bridge", () => {
  assert.equal(readCodevalancheHostLoadBridge({}), null)
  assert.equal(readCodevalancheHostLoadBridge({ codevalancheDesktop: { hostLoad: { watch() {} } } }), null)
  const shell = fakeBridge()
  assert.equal(readCodevalancheHostLoadBridge({ codevalancheDesktop: { hostLoad: shell.bridge } }), shell.bridge)
})

test("a delayed watch reply cannot replace a live sample or allocate a second pending lease", async () => {
  const shell = fakeBridge()
  const clock = manualTimers()
  const seen: number[] = []
  const stop = watchCodevalancheHostLoad(shell.bridge, s => seen.push(s.cpu.usedPercent), { schedule: clock.schedule })
  try {
    clock.tick()
    shell.push({ ...snapshot, sampledAt: snapshot.sampledAt + 2_000, cpu: { usedPercent: 12 } })
    await settle()
    assert.deepEqual({ calls: shell.calls, seen }, { calls: ["watch:new"], seen: [12] })
  } finally {
    stop()
  }
})

test("a refused watch retries on the next tick without using the refused snapshot", async () => {
  const shell = fakeBridge()
  const clock = manualTimers()
  const seen: HostLoadSnapshot[] = []
  let attempts = 0
  const stop = watchCodevalancheHostLoad({
    ...shell.bridge,
    watch: async id => ++attempts === 1 ? { ok: false, watcherId: "refused", snapshot } : shell.bridge.watch(id),
  }, item => seen.push(item), { schedule: clock.schedule })
  await settle()
  assert.deepEqual(seen, [])
  clock.tick()
  await settle()
  stop()
  assert.deepEqual(seen, [snapshot])
  assert.deepEqual(shell.calls, ["watch:new", "unwatch:w1"])
})

test("a failed renewal releases the pending request and retries the same lease", async () => {
  const shell = fakeBridge()
  const clock = manualTimers()
  let attempts = 0
  const stop = watchCodevalancheHostLoad({
    ...shell.bridge,
    watch: async id => {
      if (++attempts === 2) throw new Error("synthetic transport failure")
      return shell.bridge.watch(id)
    },
  }, () => {}, { schedule: clock.schedule })
  await settle()
  clock.tick()
  await settle()
  clock.tick()
  await settle()
  stop()
  assert.deepEqual(shell.calls, ["watch:new", "watch:w1", "unwatch:w1"])
})
