import assert from "node:assert/strict"
import test from "node:test"
import * as lifecycle from "../lib/desktop/updates/codevalancheDesktopAppUpdateLifecycle.ts"
import { observeCodevalancheDesktopUpdateRestart } from "../lib/desktop/codevalancheDesktopStagedInstallClient.ts"

function create(input: Record<string, unknown>) {
  const factory = (lifecycle as Record<string, unknown>).createCodevalancheDesktopUpdateInstallOwner
  assert.equal(typeof factory, "function", "all update callers must use the same native readiness adapter")
  return (factory as (input: unknown) => any)(input)
}
const observation = (patch: Record<string, unknown> = {}) => ({
  schema: "codevalanche.update-restart-activity@1", nonce: "a".repeat(48), fingerprint: "b".repeat(64),
  version: "2", rollback: false, activeTaskCount: 0, observedAtMs: 1_000, ...patch,
})

test("native busy refuses all update launchers without asking to interrupt work", async () => {
  for (const action of ["install", "open-installer"] as const) {
    const calls: string[] = []
    const owner = create({
      publishActivity: async () => { calls.push("publish"); return true },
      observeRestart: (version: string) => observeCodevalancheDesktopUpdateRestart(version, false, {
        codevalancheDesktop: { updates: { observeRestart: async () => { calls.push("observe"); return { ok: true, observation: observation({ activeTaskCount: 1 }) } } } },
      }),
      launchInstall: async () => { calls.push("install"); return { ok: true } },
      launchOpen: async () => { calls.push("open"); return { ok: true } },
    })
    assert.equal((await owner.request("2", action)).outcome, "blocked")
    assert.deepEqual(calls, ["publish", "observe"])
  }
})

test("malformed, wrong-version and unavailable native observations never become a free answer", async () => {
  for (const answer of [
    { ok: false, error: "unknown" },
    { ok: true, observation: observation({ nonce: "invalid" }) },
    { ok: true, observation: observation({ version: "3" }) },
    { ok: true, observation: observation({ rollback: true }) },
    { ok: true, observation: observation({ activeTaskCount: undefined }) },
  ]) {
    let launched = false
    const owner = create({
      publishActivity: async () => true,
      observeRestart: (version: string) => observeCodevalancheDesktopUpdateRestart(version, false, { codevalancheDesktop: { updates: { observeRestart: async () => answer } } }),
      launchInstall: async () => { launched = true; return { ok: true } },
      launchOpen: async () => { launched = true; return { ok: true } },
    })
    assert.equal((await owner.request("2", "install")).outcome, "blocked")
    assert.equal(launched, false)
  }
})

test("unpublished current activity blocks rather than falling back to an old native zero", async () => {
  let observed = false
  const owner = create({
    publishActivity: async () => { throw Error("publisher unavailable") },
    observeRestart: async () => { observed = true; return { ok: true, observation: observation() } },
    launchInstall: async () => ({ ok: true }), launchOpen: async () => ({ ok: true }),
  })
  assert.equal((await owner.request("2", "install")).outcome, "blocked")
  assert.equal(observed, false)
})

test("a rejected activity publication cannot reuse an old native free answer", async () => {
  let observed = false
  const owner = create({
    publishActivity: async () => false,
    observeRestart: async () => { observed = true; return { ok: true, observation: observation() } },
    launchInstall: async () => ({ ok: true }), launchOpen: async () => ({ ok: true }),
  })
  assert.equal((await owner.request("2", "install")).outcome, "blocked")
  assert.equal(observed, false)
})

test("the last announcement surface disappearing cancels a late readiness answer", async () => {
  let answer!: (value: unknown) => void
  let launched = false
  const owner = create({
    publishActivity: async () => true,
    observeRestart: () => new Promise(resolve => { answer = resolve }),
    launchInstall: async () => { launched = true; return { ok: true } },
    launchOpen: async () => { launched = true; return { ok: true } },
  })
  const releaseSidebar = owner.retainSurface()
  const releaseAbout = owner.retainSurface()
  const result = owner.request("2", "install", true)
  let settled = false
  void result.then(() => { settled = true })
  await Promise.resolve()
  releaseAbout()
  await Promise.resolve()
  assert.equal(settled, false, "one remaining announcement surface keeps the attempt alive")
  // #137: an automatic attempt asks quietly; only its countdown is ever drawn.
  assert.equal(owner.snapshot().phase, "idle")
  releaseSidebar()
  assert.deepEqual(await result, { outcome: "cancelled" })
  answer({ ok: true, observation: observation() })
  await Promise.resolve()
  assert.equal(launched, false)
  assert.equal(owner.snapshot().phase, "idle")
  assert.deepEqual(await owner.request("2", "install", true), { outcome: "cancelled" }, "a late lifecycle settings answer cannot start another countdown after unmount")
})
