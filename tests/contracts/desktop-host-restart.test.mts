import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"
import {
  isCodevalancheSidecarRestartAccepted as accepted,
  resolveCodevalancheSidecarRestartAnswer as next,
} from "../../app/studio/_components/codevalancheStudioRestartGateModel.ts"
import { generateDesktopHost } from "../../scripts/contracts/generate-desktop-host.mjs"

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replace(/\r\n/g, "\n")
const producer = "desktop/src-tauri/src/commands/service_recovery.rs"
const bridge = "desktop/src-tauri/src/desktop-host-bridge.js"
const confirmation = "ab".repeat(16)
const question = { ok: true, outcome: "already-running", confirmation }
const success = { ok: true, outcome: "accepted" }
const refusal = { ok: false, error: "unauthorized_sender" }

test("Help never credits an ambiguous restart and never repeats a malformed question", () => {
  for (const raw of [
    { ...success, error: refusal.error }, { ...success, confirmation }, { ...question, error: "failure" },
    { ...question, ok: 1 }, { ...question, confirmation: confirmation.toUpperCase() },
    { ...question, confirmation: confirmation.slice(1) }, { ...question, confirmation: confirmation + "0" },
    Object.create(success), Object.create(question), Object.assign([], success),
  ]) {
    assert.equal(accepted(raw), false)
    assert.deepEqual(next(raw), { kind: "done" })
  }
})

test("Help reads only data properties even on the restart refusal path", () => {
  let reads = 0
  const accessor = { get ok() { reads++; return true }, outcome: "accepted" }
  const proxy = Proxy.revocable({}, {})
  proxy.revoke()
  for (const raw of [accessor, proxy.proxy, Object.defineProperty({ ...success }, "ok", { enumerable: false })]) {
    assert.equal(accepted(raw), false)
    assert.deepEqual(next(raw), { kind: "done" })
  }
  assert.equal(reads, 0)
})

test("the Studio restart adapter carries the optional question and preserves all native answers", async () => {
  const calls: unknown[] = []
  let raw: unknown = question
  const window = { __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: async (name: string, args: unknown) => { calls.push([name, structuredClone(args)]); return raw },
  } }
  runInNewContext(read(bridge), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 36, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const api = Reflect.get(window, "codevalancheDesktop").windowControls
  const followUp = next(await api.restartSidecar())
  assert.deepEqual(followUp, { kind: "ask", confirmation })
  assert.equal(accepted(question), false)
  assert.equal(followUp.kind, "ask")
  raw = success
  assert.equal(accepted(await api.restartSidecar(followUp.confirmation)), true)
  assert.deepEqual(calls, [["sidecar_request_restart", {}], ["sidecar_request_restart", { confirmation }]])
  const { readDesktopRestartAnswer: decode } = await import("../../lib/generated/contracts/desktop-host/index.ts")
  assert.deepEqual(decode(question), question)
  for (const answer of [success, refusal, { ok: true, outcome: "stopped" }, { ok: true, outcome: "already-running" }]) {
    assert.deepEqual(decode(answer), answer)
    assert.deepEqual(next(answer), { kind: "done" })
    assert.equal(accepted(answer), answer === success)
  }
  for (const malformed of [null, {}, false, { ok: true }, { ok: false, error: "other" },
    { ...success, outcome: "other" }, { ...question, confirmation: null }, { ...question, outcome: "stopped" },
    { ...success, error: refusal.error }, { ...refusal, outcome: "accepted" }]) assert.equal(decode(malformed), null)
})

function change(file: string, before: string, after: string) {
  const source = read(file)
  assert.ok(source.includes(before), before)
  return generateDesktopHost((path: string) => path === file ? source.replace(before, after) : read(path))
}

test("all restart outcome names and the refusal follow Rust independently", () => {
  const baseline = generateDesktopHost()
  assert.ok(baseline.includes("sidecar_request_restart: { args: { confirmation?: string | null }; result: DesktopRestartAnswer }"))
  for (const [prefix, original] of [
    ["ManualRestartOutcome::Accepted => ", "accepted"],
    ["ManualRestartOutcome::AlreadyRunning => ", "already-running"],
    ["ManualRestartOutcome::Stopped => ", "stopped"],
    ["const UNAUTHORIZED: &str = ", "unauthorized_sender"],
  ]) {
    const changed = change(producer, prefix + JSON.stringify(original), prefix + '"mutated-value"')
    assert.ok(changed !== baseline)
    assert.ok(changed.includes('"mutated-value"'))
    assert.ok(changed.replace('"mutated-value"', JSON.stringify(original)) === baseline)
  }
})

test("restart generation blocks request drift and every contradictory native answer shape", () => {
  for (const [before, after] of [
    ["confirmation: Option<String>", "confirmation: String"],
    ["ticket.len() <= MAX_CONFIRMATION_LEN", "ticket.len() > MAX_CONFIRMATION_LEN"],
    ["MAX_CONFIRMATION_LEN: usize = 64", "MAX_CONFIRMATION_LEN: usize = 31"],
    [".simple().to_string()", ".hyphenated().to_string()"],
    ['"ok": false', '"ok": true'], ['"error": UNAUTHORIZED', '"reason": UNAUTHORIZED'],
    ['"ok": true', '"ok": false'], ['"outcome": manual_restart_outcome_name(outcome)', '"result": "accepted"'],
    ['"confirmation": confirmation', '"other": confirmation'],
    ["AlreadyRunning && is_healthy()", "Stopped && is_healthy()"],
    ['Stopped => "stopped"', 'Stopped => "accepted"'],
    ['Stopped => "stopped"', 'Stopped => "stopped", ManualRestartOutcome::New => "new"'],
    ['Self::Finished(outcome) => json!({ "ok": true, "outcome":', 'Self::Finished(outcome) => json!({ "ok": true, "error": "no", "outcome":'],
  ]) assert.throws(() => change(producer, before, after), /Desktop restart/u)
  assert.throws(() => change(bridge, "? { confirmation } : {}", "? {} : { confirmation }"), /Desktop restart: adapter/u)
})
