import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

/**
 * H26 (mandate 12.5, the "Orca updater" row) - ONE owner of the application
 * update state, monotonic snapshots, and the same state on every surface.
 *
 * The two halves of this file are deliberately different in kind. The
 * structural cases state where the state may be READ from, because two
 * independent readers of one machine fact is the defect itself and no
 * behavioural test of either surface alone can see it. The behavioural cases
 * drive the owner: what happens when a slow read lands after a command, what
 * two subscribers see at the same instant, and what the timer costs per minute.
 */

const ROOT = path.join(import.meta.dirname, "../..")
const OWNER_MODULE = "../../lib/desktop/updates/codevalancheDesktopUpdateStateOwner.ts"

const UPDATE_SURFACES = [
  "app/studio/_components/CodevalancheStudioSidebarUpdateNotice.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsUpdatesSection.tsx",
]

type UpdateStateLike = {
  status: string
  currentVersion: string
  latestVersion: string
  bytesDownloaded: number
  totalBytes: number | null
  resumed: boolean
  failureCode: string
  enabled: boolean
}

function updateState(patch: Partial<UpdateStateLike> = {}): UpdateStateLike {
  return {
    status: "idle",
    currentVersion: "0.2.7379",
    latestVersion: "",
    bytesDownloaded: 0,
    totalBytes: null,
    resumed: false,
    failureCode: "",
    enabled: true,
    ...patch,
  }
}

/** Everything already queued runs; nothing new is waited for. */
function drainMicrotasks(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

/** A clock nothing waits for: time only moves when a case says it does. */
function createTestClock() {
  let nowMs = 0
  let nextId = 1
  const armed = new Map<number, { at: number; fire: () => void }>()
  return {
    now: () => nowMs,
    schedule: (fire: () => void, delayMs: number) => {
      const id = nextId
      nextId += 1
      armed.set(id, { at: nowMs + Math.max(0, delayMs), fire })
      return id
    },
    cancel: (id: number) => {
      armed.delete(id)
    },
    armedCount: () => armed.size,
    async advance(byMs: number): Promise<void> {
      const target = nowMs + byMs
      for (;;) {
        let due: [number, { at: number; fire: () => void }] | null = null
        for (const entry of armed.entries()) {
          if (entry[1].at > target) continue
          if (!due || entry[1].at < due[1].at) due = entry
        }
        if (!due) break
        armed.delete(due[0])
        nowMs = due[1].at
        due[1].fire()
        // Let the read this tick started settle, and the next tick be armed,
        // before the clock looks for what is due.
        await drainMicrotasks()
      }
      nowMs = target
      await drainMicrotasks()
    },
  }
}

test("only the owner reads the update state on a timer", () => {
  const offenders = UPDATE_SURFACES.filter((relative) => {
    const source = fs.readFileSync(path.join(ROOT, relative), "utf8")
    return /readCodevalancheDesktopUpdateState/u.test(source) && /set(?:Timeout|Interval)\(/u.test(source)
  })
  assert.deepEqual(
    offenders,
    [],
    "a surface polls the update state itself, so two surfaces can hold two answers to one machine question: "
      + offenders.join(", "),
  )
})

test("no surface keeps a command result as its own private truth", () => {
  const offenders = UPDATE_SURFACES.filter((relative) => (
    /setState\(result\.state\)/u.test(fs.readFileSync(path.join(ROOT, relative), "utf8"))
  ))
  assert.deepEqual(
    offenders,
    [],
    "a command result written into one surface's local state leaves the other surface showing the state "
      + `before the command: ${offenders.join(", ")}`,
  )
})

test("a read that started earlier cannot overwrite the answer a command already returned", async () => {
  const owner = await import(OWNER_MODULE)
  let settleRead = (_state: UpdateStateLike) => {}
  const clock = createTestClock()
  const instance = owner.createCodevalancheDesktopUpdateStateOwner({
    readState: () => new Promise<UpdateStateLike>((resolve) => { settleRead = resolve }),
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
  })
  const interest = instance.observe({ intervalMs: 5000 })
  await clock.advance(5000)

  // The user pressed Download. The command answers with the newer world.
  instance.publishCommandResult(updateState({ status: "downloading", latestVersion: "0.2.7400", bytesDownloaded: 10 }))
  assert.equal(instance.snapshot()?.state.status, "downloading")

  // The poll that was already in flight when the command was sent now lands,
  // describing the world before it.
  settleRead(updateState({ status: "available", latestVersion: "0.2.7400" }))
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(instance.snapshot()?.state.status, "downloading", "a stale read overwrote a newer push")
  assert.equal(instance.snapshot()?.state.bytesDownloaded, 10, "the transfer progress was lost to a stale read")
  interest.release()
})

test("two surfaces subscribed to the owner never hold two different states", async () => {
  const owner = await import(OWNER_MODULE)
  const clock = createTestClock()
  let answer = updateState({ status: "available", latestVersion: "0.2.7400" })
  const instance = owner.createCodevalancheDesktopUpdateStateOwner({
    readState: async () => answer,
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
  })
  const sidebar: string[] = []
  const card: string[] = []
  instance.subscribe((snapshot: { state: UpdateStateLike }) => sidebar.push(snapshot.state.status))
  instance.subscribe((snapshot: { state: UpdateStateLike }) => card.push(snapshot.state.status))
  const sidebarInterest = instance.observe({ intervalMs: 5000 })
  const cardInterest = instance.observe({ intervalMs: 5000 })

  await clock.advance(5000)
  answer = updateState({ status: "downloading", latestVersion: "0.2.7400", bytesDownloaded: 64, totalBytes: 128 })
  await clock.advance(5000)
  instance.publishCommandResult(updateState({ status: "paused", latestVersion: "0.2.7400", bytesDownloaded: 64, totalBytes: 128 }))

  assert.deepEqual(sidebar, card)
  assert.deepEqual(sidebar, ["available", "downloading", "paused"])
  sidebarInterest.release()
  cardInterest.release()
})

test("one timer serves both surfaces, at the shortest cadence either of them asked for", async () => {
  const owner = await import(OWNER_MODULE)
  const clock = createTestClock()
  let reads = 0
  const instance = owner.createCodevalancheDesktopUpdateStateOwner({
    readState: async () => {
      reads += 1
      return updateState({ status: "available", latestVersion: "0.2.7400" })
    },
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
  })
  assert.equal(clock.armedCount(), 0, "the owner armed a timer before anything asked to observe")

  // Both surfaces mounted and idle: this is the shape the two independent
  // pollers had, where the same minute cost 12 reads each.
  const sidebar = instance.observe({ intervalMs: 5000 })
  const card = instance.observe({ intervalMs: 5000 })
  await clock.advance(60_000)
  assert.equal(reads, 12, "one owner, one read per cadence tick")
  assert.equal(2 * 12, 24, "the two independent pollers this replaces issued 24 reads over the same minute")

  // The transfer starts: the sidebar asks for the progress cadence and the
  // owner follows the shortest request, so the progress bar keeps its 500 ms.
  reads = 0
  sidebar.setIntervalMs(500)
  await clock.advance(5_000)
  assert.equal(reads, 10)

  // The Settings tab went away while nothing is transferring: its interest is
  // released and the sidebar's cadence is untouched.
  reads = 0
  sidebar.setIntervalMs(5000)
  card.release()
  await clock.advance(60_000)
  assert.equal(reads, 12)

  // Nothing is observing at all: the owner asks the machine nothing.
  reads = 0
  sidebar.release()
  assert.equal(clock.armedCount(), 0)
  await clock.advance(60_000)
  assert.equal(reads, 0)
})

test("a surface that arrives late is handed what the owner already knows, without a read of its own", async () => {
  const owner = await import(OWNER_MODULE)
  const clock = createTestClock()
  let reads = 0
  const instance = owner.createCodevalancheDesktopUpdateStateOwner({
    readState: async () => {
      reads += 1
      return updateState({ status: "downloaded", latestVersion: "0.2.7400" })
    },
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
  })
  const sidebar = instance.observe({ intervalMs: 5000 })
  await clock.advance(5000)
  assert.equal(reads, 1)

  const seen: string[] = []
  instance.subscribe((snapshot: { state: UpdateStateLike }) => seen.push(snapshot.state.status))
  assert.equal(instance.snapshot()?.state.status, "downloaded")
  assert.deepEqual(seen, [], "subscribing is not an event; the late surface reads the snapshot it was handed")
  assert.equal(reads, 1, "a surface that arrived after the answer asked the machine again")
  sidebar.release()
})

test("the process-wide owner is one object, and a cold read happens only where nothing is observing", async () => {
  const owner = await import(OWNER_MODULE)
  owner.__resetCodevalancheDesktopUpdateStateOwnerForTests()
  let reads = 0
  const readState = async () => {
    reads += 1
    return updateState({ status: "up-to-date" })
  }
  const first = owner.getCodevalancheDesktopUpdateStateOwner(readState)
  const second = owner.getCodevalancheDesktopUpdateStateOwner(readState)
  assert.equal(first, second, "two surfaces built two owners of one machine fact")
  await first.refreshNow()
  assert.equal(reads, 1)
  // Concurrent refreshes are one read: the answer is shared, not raced.
  await Promise.all([first.refreshNow(), second.refreshNow()])
  assert.equal(reads, 2)
  assert.equal(first.snapshot()?.state.status, "up-to-date")
  owner.__resetCodevalancheDesktopUpdateStateOwnerForTests()
})
