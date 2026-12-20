import assert from "node:assert/strict"
import test from "node:test"
import { runCodevalancheDesktopAutomaticUpdateDownload as download, normalizeCodevalancheDesktopUpdateSettings as normalize, withCodevalancheDesktopAutomaticDownload as choose } from "../../lib/desktop/updates/codevalancheDesktopUpdateAutoDownload.ts"
import { parseCodevalancheDesktopUpdateRollout as parse, isCodevalancheDesktopUpdateRolloutEligible as eligible } from "../../lib/desktop/updates/codevalancheDesktopUpdateRollout.ts"
import { decideCodevalancheAccountAuthReload as decide, readCodevalancheAccountReloadStreak as read, writeCodevalancheAccountReloadStreak as write } from "../../lib/codevalanche/session/codevalancheAccountAuthReloadBackoff.ts"

test("login recovery stays bounded across document reloads, then permits a later login", () => {
  const values = new Map<string, string>()
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) } }
  let nowMs = 100_000
  for (const delay of [400, 800, 1600, 3200, 6400, 10000]) {
    const result = decide({ streak: read(storage), nowMs })
    assert.equal(result.reload, true)
    if (!result.reload) throw new Error("unexpected refusal")
    assert.equal(result.delayMs, delay)
    write(storage, result.streak)
    nowMs += delay
  }
  assert.deepEqual(decide({ streak: read(storage), nowMs }), { reload: false, reason: "attempts-exhausted" })
  assert.equal(decide({ streak: read(storage), nowMs: nowMs + 600_000 }).reload, true)
})

test("login survives corrupt or inaccessible session storage", () => {
  for (const raw of ["{", "null", "[]", '{"attempts":"bad","lastReloadAtMs":1}']) {
    assert.equal(read({ getItem: () => raw, setItem() {} }), null)
  }
  const blocked = { getItem(): string { throw new Error("blocked") }, setItem() { throw new Error("blocked") } }
  assert.equal(read(blocked), null)
  assert.doesNotThrow(() => write(blocked, { attempts: 1, lastReloadAtMs: 100 }))
})

test("update migration happens once and preserves an explicit application opt-out", () => {
  const migrated = normalize({ automaticDownload: false })
  assert.equal(migrated.automaticDownload, true)
  const saved = JSON.parse(JSON.stringify(choose(migrated, false)))
  assert.equal(normalize(saved).automaticDownload, false)
})

test("automatic updater does not download when delivery is disabled during check", async () => {
  const commands: string[] = []
  const result = await download({
    enabled: true,
    readState: async () => ({ status: "idle", enabled: true, latestVersion: "" }),
    sendCommand: async action => {
      commands.push(action)
      return { ok: true, state: { status: "available", enabled: false, latestVersion: "1.1.0" } }
    },
  })
  assert.deepEqual(result, { outcome: "unavailable", reason: "update_delivery_not_configured" })
  assert.deepEqual(commands, ["check"])
})

test("revoked consent after check prevents automatic download", async () => {
  const commands: string[] = []
  const result = await download({
    enabled: true,
    readState: async () => ({ status: "idle", enabled: true, latestVersion: "" }),
    sendCommand: async action => { commands.push(action); return { ok: true, state: { status: "available", enabled: true, latestVersion: "1.1.0" } } },
    authorizeDownload: async () => ({ ok: false, reason: "consent_off" }),
  })
  assert.deepEqual(result, { outcome: "consent_revoked", reason: "consent_off" })
  assert.deepEqual(commands, ["check"])
})

test("paused or staged updates never restart downloading", async () => {
  for (const status of ["paused", "downloading", "verifying", "ready_to_install", "installing"]) {
    assert.deepEqual(await download({
      enabled: true,
      readState: async () => ({ status, enabled: true, latestVersion: "1.1.0" }),
      sendCommand: async () => { throw new Error("must not send") },
    }), { outcome: "already_handled", status })
  }
})

test("rollout refuses calendar dates that JavaScript silently normalizes", () => {
  for (const at of ["2026-02-30T08:00:00Z", "2026-04-31T08:00:00Z", "2026-01-01T24:00:00Z"]) {
    assert.equal(parse({ percent: 0, schedule: [{ at, percent: 100 }] }), null, at)
  }
})

test("rollout switches at the exact signed time and missing installation identity stays excluded until 100 percent", () => {
  const rollout = parse({ percent: 10, schedule: [{ at: "2026-10-25T08:00:00Z", percent: 100 }] })!
  for (const [nowMs, expected] of [[Date.parse("2026-10-25T07:59:59.999Z"), false], [Date.parse("2026-10-25T08:00:00Z"), true]] as const) {
    assert.equal(eligible({ rollout, version: "1.1.0", nowMs }), expected)
  }
  assert.ok(parse({ percent: 0, schedule: [{ at: "2028-02-29T08:00:00.1Z", percent: 100 }] }))
})
