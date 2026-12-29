import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { desktopPowerContract } from "../../scripts/contracts/desktop-host-power.mjs"
import { openCodevalancheDesktopWindowsPowerSettings as openSettings } from "../../lib/desktop/codevalancheDesktopPowerClient.ts"

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const success = { ok: true, uri: "ms-settings:powersleep", mutatedPowerPlan: false }
const failure = { ok: false, error: "open_failed" }

async function receive(value: unknown, mode: "reply" | "absent" | "throw" = "reply") {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "window")
  const calls: unknown[][] = []
  const power = { openWindowsPowerSettings: async (...args: unknown[]) => {
    calls.push(args)
    if (mode === "throw") throw new Error("fixture")
    return value
  } }
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: mode === "absent" ? undefined : { codevalancheDesktop: { power } } })
    const answer = await openSettings()
    assert.deepEqual(calls, mode === "absent" ? [] : [[]])
    return answer
  } finally {
    if (prior) Object.defineProperty(globalThis, "window", prior)
    else Reflect.deleteProperty(globalThis, "window")
  }
}

test("the power settings client preserves the native receipt and explicit refusals", async () => {
  assert.deepEqual(await receive(success), success)
  for (const error of ["unsupported_platform", "open_failed", "unauthorized_sender", "host_authority_unavailable",
    "power_request_invalid", "power_result_invalid", "unavailable"]) {
    assert.deepEqual(await receive({ ok: false, error }), { ok: false, error })
  }
})

test("an absent bridge or thrown settings request keeps the existing failure", async () => {
  assert.deepEqual(await receive(null, "absent"), { ok: false, error: "unavailable" })
  assert.deepEqual(await receive(null, "throw"), failure)
})

test("power settings require the exact destination and an unchanged power plan", async () => {
  for (const value of [
    { ok: true }, { ok: true, uri: success.uri }, { ...success, ok: 1 }, { ...success, uri: "other" },
    { ...success, mutatedPowerPlan: true }, { ...success, mutatedPowerPlan: 0 }, { ...success, error: "open_failed" },
  ]) assert.deepEqual(await receive(value), failure)
})

test("invalid settings replies become a local failure without exposing unexpected data", async () => {
  for (const value of [null, undefined, [], { ok: false }, { ok: false, error: "other" },
    { ...failure, uri: success.uri }, { ...failure, error: {} }, Object.create(success)]) {
    assert.deepEqual(await receive(value), failure)
  }
  let reads = 0
  assert.deepEqual(await receive({ ...success, get uri() { reads++; return success.uri } }), failure)
  assert.equal(reads, 0)
})

test("settings receipts follow the Rust producer and validator alongside the no-argument adapter", () => {
  const root = "desktop/src-tauri/src/"
  const owner = root + "commands/authorities/power.rs", adapter = root + "commands/power.rs"
  const bridge = read(root + "desktop-host-bridge.js")
  const baseline = desktopPowerContract(read, bridge)
  const command = "power_open_windows_power_settings"
  assert.deepEqual(baseline.signatures.get(command), { request: "null", result: "PowerSettingsAnswer" })
  const output = read("lib/generated/contracts/desktop-host/index.ts")
  assert.ok(output.includes(baseline.lines.join("\n")))
  assert.ok(output.includes(command + ": { args: { request: null }; result: PowerSettingsAnswer }"))
  assert.ok(bridge.includes("openWindowsPowerSettings: () => noArgs('power_open_windows_power_settings')"))
  assert.ok(read(root + "host_bridge.rs").includes(command + ' => ("power.openWindowsPowerSettings", HostGroup::Power)'))
  const change = (file: string, before: string, after: string) => {
    const source = read(file)
    assert.ok(source.includes(before), before)
    return desktopPowerContract((name: string) => name === file ? source.replace(before, after) : read(name), bridge)
      .lines.join("\n")
  }
  for (const [file, before, after] of [
    [owner, 'WINDOWS_POWER_SETTINGS_URI: &str = "ms-settings:powersleep"', 'WINDOWS_POWER_SETTINGS_URI: &str = "other"'],
    [owner, '"power.openWindowsPowerSettings" => self.open_settings()', '"power.openWindowsPowerSettings" => self.get_status()'],
    [owner, "mutated_power_plan: Flag,", "mutated_power_plan: true,"],
    [owner, "uri: SettingsUri,", "url: SettingsUri,"],
    [adapter, 'Some("ms-settings:powersleep")', 'Some("other")'],
    [adapter, 'object.get("mutatedPowerPlan").and_then(Value::as_bool) != Some(false)',
      'object.get("mutatedPowerPlan").and_then(Value::as_bool) != Some(true)'],
    [adapter, 'empty_request(request, REQUEST_INVALID)', "Ok(())"],
  ]) assert.throws(() => change(file, before, after), /Desktop power:/u)
  for (const [file, before] of [[owner, '"unsupported_platform"'], [owner, '"open_failed"'], [adapter, '"power_result_invalid"']]) {
    assert.notEqual(change(file, before, '"changed_failure"'), baseline.lines.join("\n"))
  }
})
