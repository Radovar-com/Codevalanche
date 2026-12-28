import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  desktopPowerPublicationReceipt, heartbeatNoteLimitBytes, isDesktopPowerPublication,
  powerPublicationLimits, readDesktopHeartbeat, readDesktopMenuRows, readDesktopPowerPublication,
} from "../../lib/generated/contracts/desktop-host/index.ts"
import { generateDesktopHost } from "../../scripts/contracts/generate-desktop-host.mjs"
import { shellRepliesFile } from "../../scripts/contracts/desktop-host-shell-replies.mjs"

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")

test("heartbeat keeps an ordinary beat distinct from all five document outcomes", () => {
  assert.equal(heartbeatNoteLimitBytes, 4096)
  for (const health of ["pending", "retry", "written", "not-watched", "replaced"]) {
    const reply = { ok: true, health }
    assert.deepEqual(readDesktopHeartbeat(reply), reply)
  }
  for (const reply of [{ ok: true }, { ok: false, error: "unauthorized_sender" }]) {
    assert.deepEqual(readDesktopHeartbeat(reply), reply)
  }
  for (const value of [
    null, { ok: false }, { ok: true, health: null }, { ok: true, health: "future" },
    { ok: true, error: "unauthorized_sender" }, Object.create({ ok: true }),
    { ok: true, get health() { throw new Error("never read accessors") } },
  ]) assert.equal(readDesktopHeartbeat(value), null)
})

test("older menu metadata and individually damaged rows still reach row normalization", () => {
  const keymap = { good: { chord: null, condition: null }, old: false }
  assert.equal(readDesktopMenuRows({ ok: true, keymap, revision: 1 }), keymap)
  assert.equal(readDesktopMenuRows({ ok: false, keymap }), null)
  assert.equal(readDesktopMenuRows({ ok: true, get keymap() { throw new Error("never read accessors") } }), null)
  assert.equal(readDesktopMenuRows(Object.create({ ok: true, keymap })), null)
})

test("power claims use UTF-16 length, Rust whitespace and exact work identity", () => {
  const { claims, workIdUtf16 } = powerPublicationLimits
  const claim = (workId: string, kind = "agent_run") => ({ workId, kind })
  const accepts = (...items: unknown[]) => isDesktopPowerPublication({ claims: items })
  const full = Array.from({ length: claims }, (_, i) => claim(String(i)))
  assert.equal(accepts(), true)
  assert.equal(accepts(...full), true)
  assert.equal(accepts(...full, claim("more")), false)
  const edge = "🌍".repeat(workIdUtf16 / 2) + "x".repeat(workIdUtf16 % 2)
  assert.equal(accepts(claim(edge, "automation_run")), true)
  assert.equal(accepts(claim(edge + "x")), false)
  const cases = JSON.parse(read("desktop/src-tauri/src/commands/shell_reply/power-work-ids.json"))
  for (const [id, valid] of cases) assert.equal(accepts(claim(id)), valid, JSON.stringify(id))
  for (const id of ["\ud800", "\udc00"]) assert.equal(accepts(claim(id)), false)
  assert.equal(accepts(claim("same"), claim("same", "automation_run")), false)
  assert.equal(accepts(claim("a", "terminal_command")), false)
  assert.equal(accepts({ ...claim("a"), extra: true }), false)
  assert.equal(isDesktopPowerPublication({ claims: Array(1) }), false)
})

test("power publication preserves admission errors and separates the older bare acknowledgement", () => {
  const reply = { ok: true, activeTaskCount: 2, held: false, holdReason: "setting_off" }
  assert.deepEqual(readDesktopPowerPublication(reply), reply)
  for (const error of [
    "unauthorized_sender", "host_authority_unavailable", "power_request_invalid", "power_result_invalid",
    "update_activity_unavailable", "update_restart_quiescing", "update_activity_epoch_exhausted", "unknown_owner",
  ]) {
    assert.deepEqual(readDesktopPowerPublication({ ok: false, error }), { ok: false, error })
  }
  assert.equal(readDesktopPowerPublication({ ok: true }), null)
  assert.deepEqual(desktopPowerPublicationReceipt({ ok: true }), { ok: true })
  const unconfirmed = { ...reply, holdReason: "holding" }
  assert.deepEqual(readDesktopPowerPublication(unconfirmed), unconfirmed)
  assert.deepEqual(readDesktopPowerPublication({ ...reply, activeTaskCount: 0 }), { ...reply, activeTaskCount: 0 })
  for (const impossible of [{ ...reply, held: true }, { ...reply, holdReason: "no_qualifying_work" },
    { ...unconfirmed, activeTaskCount: 0 }, { ...reply, activeTaskCount: 0, holdReason: "authority_unavailable" }]) {
    assert.deepEqual(desktopPowerPublicationReceipt(impossible), { ok: false })
  }
  for (const value of [
    { ...reply, held: 0 }, { ...reply, error: "other" }, { ...reply, holdReason: "future" },
    { ...reply, activeTaskCount: -1 }, { ...reply, activeTaskCount: 1.5 }, { ok: true, held: false },
    { get ok() { throw new Error("never read accessors") } },
  ]) assert.deepEqual(desktopPowerPublicationReceipt(value), { ok: false })
})

test("each exported receipt contributes its actual fields to DesktopHost", () => {
  const baseline = generateDesktopHost(read)
  assert.equal(baseline, read("lib/generated/contracts/desktop-host/index.ts"))
  const { shapes } = JSON.parse(read(shellRepliesFile))
  for (const name of Object.keys(shapes)) {
    const projection = JSON.parse(read(shellRepliesFile))
    const row = projection.shapes[name]
    const key = row.required[0]
    row.properties.changed = row.properties[key]
    delete row.properties[key]
    row.required[0] = "changed"
    const altered = generateDesktopHost((path: string) => path === shellRepliesFile ? JSON.stringify(projection) : read(path))
    assert.notEqual(altered, baseline, name)
  }
})
