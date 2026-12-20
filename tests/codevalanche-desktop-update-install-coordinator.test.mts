import assert from "node:assert/strict"
import test from "node:test"
import * as lifecycle from "../lib/desktop/updates/codevalancheDesktopAppUpdateLifecycle.ts"

function clock() {
  let now = 0
  let sequence = 0
  const timers = new Map<number, { at: number; callback: () => void }>()
  return {
    now: () => now,
    schedule(callback: () => void, delay: number) {
      const id = ++sequence
      timers.set(id, { at: now + delay, callback })
      return id
    },
    cancelTimer(handle: unknown) { timers.delete(handle as number) },
    async advance(ms: number) {
      for (let i = 0; i < 12; i++) await Promise.resolve()
      const end = now + ms
      for (;;) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0]
        if (!next || next[1].at > end) break
        now = next[1].at
        timers.delete(next[0])
        next[1].callback()
        for (let i = 0; i < 12; i++) await Promise.resolve()
      }
      now = end
      for (let i = 0; i < 12; i++) await Promise.resolve()
    },
  }
}

function create(input: Record<string, unknown>) {
  const factory = (lifecycle as Record<string, unknown>).createCodevalancheDesktopUpdateInstallCoordinator
  assert.equal(typeof factory, "function", "application update callers need one cancellable 10-second coordinator")
  return (factory as (input: unknown) => any)(input)
}

test("a free verified version is visible for ten full seconds before one native launcher call", async () => {
  const time = clock()
  const launches: string[] = []
  const coordinator = create({ ...time, readReadiness: async () => ({ free: true }) })
  const attempt = coordinator.request({ version: "2", action: "install", launch: async () => { launches.push("2"); return { ok: true } } })
  await time.advance(0)
  assert.equal(coordinator.snapshot().phase, "countdown")
  assert.equal(coordinator.snapshot().remainingSeconds, 10)
  await time.advance(9_999)
  assert.deepEqual(launches, [])
  await time.advance(1)
  assert.deepEqual(launches, ["2"])
  assert.equal((await attempt).outcome, "launched")
})

test("Sidebar and About coalesce one version into one countdown and one launcher", async () => {
  const time = clock()
  const launches: string[] = []
  const coordinator = create({ ...time, readReadiness: async () => ({ free: true }) })
  const first = coordinator.request({ version: "2", action: "install", launch: async () => { launches.push("sidebar"); return { ok: true } } })
  const second = coordinator.request({ version: "2", action: "install", launch: async () => { launches.push("about"); return { ok: true } } })
  assert.equal(first, second)
  await time.advance(10_000)
  await first
  assert.deepEqual(launches, ["sidebar"])
})

test("Later cancels a countdown and blocks automatic rearming until explicit manual intent", async () => {
  const time = clock()
  let launches = 0
  const coordinator = create({ ...time, readReadiness: async () => ({ free: true }) })
  const launch = async () => { launches++; return { ok: true } }
  const first = coordinator.request({ version: "2", action: "install", automatic: true, launch })
  await time.advance(2_000)
  coordinator.defer("2")
  assert.equal((await first).outcome, "deferred")
  await time.advance(30_000)
  assert.equal(launches, 0)
  assert.equal((await coordinator.request({ version: "2", action: "install", automatic: true, launch })).outcome, "deferred")
  const manual = coordinator.request({ version: "2", action: "install", launch })
  await time.advance(10_000)
  await manual
  assert.equal(launches, 1)
})

test("new work at the deadline cancels the install instead of carrying an old clear answer", async () => {
  const time = clock()
  let launches = 0
  const coordinator = create({ ...time, readReadiness: async () => ({ free: time.now() < 10_000 }) })
  const attempt = coordinator.request({ version: "2", action: "install", launch: async () => { launches++; return { ok: true } } })
  await time.advance(10_000)
  assert.equal((await attempt).outcome, "blocked")
  assert.equal(launches, 0)
  assert.equal(coordinator.hasCompletedCountdown("2"), false)
})

test("a late clear answer cannot resurrect an intent cancelled by Later or a new version", async () => {
  for (const change of ["later", "version"] as const) {
    const time = clock()
    let release!: (value: { free: boolean }) => void
    let launches = 0
    const coordinator = create({ ...time, readReadiness: () => new Promise(resolve => { release = resolve }) })
    const attempt = coordinator.request({ version: "2", action: "install", launch: async () => { launches++; return { ok: true } } })
    if (change === "later") coordinator.defer("2")
    else coordinator.observeVersion("3")
    release({ free: true })
    await time.advance(30_000)
    assert.notEqual((await attempt).outcome, "launched")
    assert.equal(launches, 0)
  }
})

test("readiness failures and malformed answers block, and no countdown receipt transfers to another version", async () => {
  for (const readReadiness of [async () => { throw Error("unknown") }, async () => undefined]) {
    const time = clock()
    let launches = 0
    const coordinator = create({ ...time, readReadiness })
    const attempt = coordinator.request({ version: "2", action: "open-installer", launch: async () => { launches++; return { ok: true } } })
    await time.advance(20_000)
    assert.equal((await attempt).outcome, "blocked")
    assert.equal(launches, 0)
    assert.equal(coordinator.hasCompletedCountdown("2"), false)
    assert.equal(coordinator.hasCompletedCountdown("3"), false)
  }
})

test("automatic preference revocation cancels only the automatic update intent", async () => {
  const time = clock()
  let launches = 0
  const coordinator = create({ ...time, readReadiness: async () => ({ free: true }) })
  const attempt = coordinator.request({ version: "2", action: "install", automatic: true, launch: async () => { launches++; return { ok: true } } })
  await time.advance(2_000)
  coordinator.cancelAutomatic()
  await time.advance(20_000)
  assert.equal((await attempt).outcome, "cancelled")
  assert.equal(launches, 0)
})

test("repeated ready snapshots after handoff never start another install of that version", async () => {
  const time = clock()
  let launches = 0
  const coordinator = create({ ...time, readReadiness: async () => ({ free: true }) })
  const launch = async () => { launches++; return { ok: true } }
  const first = coordinator.request({ version: "2", action: "install", automatic: true, launch })
  await time.advance(10_000)
  await first
  const second = coordinator.request({ version: "2", action: "install", automatic: true, launch })
  await time.advance(10_000)
  await second
  assert.equal(launches, 1)
})

test("a completed countdown stops being eligible on version or generation cancellation", async () => {
  const time = clock()
  const coordinator = create({ ...time, readReadiness: async () => ({ free: true }) })
  const attempt = coordinator.request({ version: "2", action: "install", launch: async () => ({ ok: true }) })
  await time.advance(10_000)
  await attempt
  assert.equal(coordinator.hasCompletedCountdown("2"), true)
  coordinator.observeVersion("3")
  assert.equal(coordinator.hasCompletedCountdown("2"), false)
  assert.equal(coordinator.hasCompletedCountdown("3"), false)
})

test("the visible seconds advance on time while a fresh native observation is still answering", async () => {
  const time = clock()
  const coordinator = create({ ...time, readReadiness: () => new Promise(resolve => time.schedule(() => resolve({ free: true }), 800)) })
  coordinator.request({ version: "2", action: "install", launch: async () => ({ ok: true }) })
  await time.advance(800)
  assert.equal(coordinator.snapshot().remainingSeconds, 10)
  await time.advance(1_000)
  assert.equal(coordinator.snapshot().remainingSeconds, 9)
  coordinator.cancel()
})

test("automatic settings invalidation cannot lend an old completion receipt to quit", async () => {
  const time = clock()
  const coordinator = create({ ...time, readReadiness: async () => ({ free: true }) })
  const attempt = coordinator.request({ version: "2", action: "install", automatic: true, launch: async () => ({ ok: true }) })
  await time.advance(10_000)
  await attempt
  coordinator.cancelAutomatic()
  assert.equal(coordinator.hasCompletedCountdown("2"), false)
})

test("a stale Later callback for the previous version cannot cancel the new version countdown", async () => {
  const time = clock()
  let launched = false
  const coordinator = create({ ...time, readReadiness: async () => ({ free: true }) })
  const attempt = coordinator.request({ version: "3", action: "install", launch: async () => { launched = true; return { ok: true } } })
  await time.advance(1_000)
  coordinator.defer("2")
  await time.advance(9_000)
  assert.equal((await attempt).outcome, "launched")
  assert.equal(launched, true)
})

// #137 (12 Oct 2026): while a run was active the sidebar drew "Install and
// restart · Later" and took it away again every 5 s. Each automatic request
// published "checking" (which the countdown draws) before asking whether the
// app was free, and the busy answer cleared it.
test("an automatic attempt that finds work running publishes nothing a surface draws", async () => {
  const time = clock()
  let launches = 0
  const coordinator = create({ ...time, readReadiness: async () => ({ free: false, error: "update_activity_running" }) })
  const drawn: string[] = []
  const unsubscribe = coordinator.subscribe(() => {
    const phase = coordinator.snapshot().phase
    if (phase === "checking" || phase === "countdown" || phase === "launching") drawn.push(phase)
  })
  for (let tick = 0; tick < 4; tick++) {
    const answer = coordinator.request({ version: "2", action: "install", automatic: true, launch: async () => { launches++; return { ok: true } } })
    await time.advance(5_000)
    assert.equal((await answer).outcome, "blocked")
  }
  assert.deepEqual(drawn, [], "a busy automatic attempt must stay invisible")
  assert.equal(launches, 0)
  unsubscribe()
})

test("the automatic countdown appears only once the app is free, and then for its full ten seconds", async () => {
  const time = clock()
  let free = false
  let launches = 0
  const coordinator = create({ ...time, readReadiness: async () => ({ free }) })
  const launch = async () => { launches++; return { ok: true } }
  assert.equal((await coordinator.request({ version: "2", action: "install", automatic: true, launch })).outcome, "blocked")
  assert.notEqual(coordinator.snapshot().phase, "checking")
  free = true
  const attempt = coordinator.request({ version: "2", action: "install", automatic: true, launch })
  await time.advance(0)
  assert.equal(coordinator.snapshot().phase, "countdown")
  assert.equal(coordinator.snapshot().remainingSeconds, 10)
  await time.advance(10_000)
  assert.equal((await attempt).outcome, "launched")
  assert.equal(launches, 1)
})

test("a click that joins a quiet automatic attempt shows it at once and owns it", async () => {
  const time = clock()
  let release!: (value: { free: boolean }) => void
  let asks = 0
  // The first answer is held; the countdown's own re-checks answer at once.
  const coordinator = create({ ...time, readReadiness: () => ++asks === 1 ? new Promise(resolve => { release = resolve }) : Promise.resolve({ free: true }) })
  const launch = async () => ({ ok: true })
  const automatic = coordinator.request({ version: "2", action: "install", automatic: true, launch })
  assert.equal(coordinator.snapshot().phase, "idle")
  const manual = coordinator.request({ version: "2", action: "install", launch })
  assert.equal(manual, automatic, "one version is one attempt")
  assert.equal(coordinator.snapshot().phase, "checking", "the click is acknowledged before the answer")
  coordinator.cancelAutomatic()
  release({ free: true })
  await time.advance(10_000)
  assert.equal((await manual).outcome, "launched", "a settings change no longer withdraws what the person asked for")
})
