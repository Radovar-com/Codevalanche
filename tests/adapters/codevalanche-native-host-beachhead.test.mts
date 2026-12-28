/**
 * Conformance proof for the Rust native-host beachhead, run on the shared Rust
 * satellite harness (`tests/helpers/rustSatelliteHarness.mts`).
 *
 * This suite used to SKIP when the binary was absent. Measured on this branch
 * pre-migration: `tests 10 / pass 0 / fail 0 / skipped 10` and EXIT 0 — a fully
 * green exit with ZERO tests executed, which no CI summary would question. The
 * harness now BUILDS the satellite or fails loudly, so the suite is red until
 * the satellite exists. That red was always there; it was invisible.
 *
 * The handshake is graded by the frozen reader of its wire shape, against the bytes
 * the real host actually wrote, and the harness re-runs this satellite's declared
 * negative controls on every grade, so no assertion here rests on a reader that
 * cannot say no. What the shell refuses in a host's answer (a newer or an older
 * protocol, a host that died) is proven beside the shell's own client, in
 * desktop/src-tauri/src/proxy/http_ingress/kernel_pool_tests.rs.
 */

import assert from "node:assert/strict"
import { once } from "node:events"
import test, { type TestContext } from "node:test"

import { NATIVE_MAX_FRAME_BYTES, NATIVE_PROTOCOL_VERSION } from "../../lib/generated/contracts/wire-constants/wire-constants.ts"
import type { readCodevalancheNativeHostHelloAck } from "../helpers/satelliteContracts/nativeHost.ts"
import {
  gradeObservation,
  prepareRustSatellite,
  runNegativeControls,
  startSatelliteProcess,
} from "../helpers/rustSatelliteHarness.mts"

const SATELLITE = "native-host-beachhead"

/** Builds the satellite or FAILS. There is no value here that could become a skip. */
const satelliteBinaries = await prepareRustSatellite(SATELLITE)
const hostExe = satelliteBinaries["codevalanche-native-host"] as string

type NativeHostHello = NonNullable<ReturnType<typeof readCodevalancheNativeHostHelloAck>>

const HELLO = JSON.stringify({ type: "hello", protocolVersion: NATIVE_PROTOCOL_VERSION, client: "beachhead-test" })

type RawSession = { stdout: string; code: number | null; exitDelayMs: number }

/**
 * Drive the host over its raw stdio protocol, and time how long it takes to die
 * after EOF. Runs through the harness, so the wait on exit is DEADLINE-BOUNDED:
 * a host that accepts the frames and then neither answers nor exits becomes a
 * failure carrying its log, never a stalled runner. Assertions read
 * `stdoutText()` — stdout only — so frame-count checks cannot be polluted by
 * anything the host writes to stderr.
 */
async function rawSession(t: TestContext, frames: ReadonlyArray<string>): Promise<RawSession> {
  const host = startSatelliteProcess(hostExe, [], { stdin: "pipe" })
  t.after(() => host.stop())
  // The exit can be seen before the last bytes the host wrote are read.
  const drained = once(host.child, "close")
  for (const frame of frames) host.write(`${frame}\n`)
  const closedStdinAt = Date.now()
  host.closeStdin()
  const code = await host.waitForExit("codevalanche-native-host (raw session)", 15_000)
  const exitDelayMs = Date.now() - closedStdinAt
  await drained
  return { stdout: host.stdoutText(), code, exitDelayMs }
}

test("the REAL hello_ack the host writes is graded by the reader of its wire shape", async (t) => {
  // The host is driven over its real stdio protocol and its actual handshake
  // bytes are graded — not a shape this test invented, and not the host's own
  // opinion of whether it conformed.
  const host = startSatelliteProcess(hostExe, [], { stdin: "pipe" })
  t.after(() => host.stop())
  host.write(`${JSON.stringify({ type: "hello", protocolVersion: NATIVE_PROTOCOL_VERSION, client: "conformance" })}\n`)
  const observation = await host.observeStdoutJsonLine("codevalanche-native-host hello_ack", 15_000)
  t.diagnostic(`host emitted: ${JSON.stringify(observation.value)}`)
  const hello = gradeObservation<NativeHostHello>(
    SATELLITE,
    "helloAck",
    observation,
    "the native host's handshake frame",
  )
  assert.equal(hello.protocolVersion, NATIVE_PROTOCOL_VERSION)
  assert.equal(hello.host, "codevalanche-native-host")
  assert.deepEqual([...hello.capabilities], [], "the beachhead grants NOTHING by default")
  assert.equal(hello.pid, host.child.pid, "the pid the host claims must be the pid this test spawned")

  // Discrimination made visible: the same reader rejects every declared way of
  // being wrong, derived from the frame the host really sent.
  const rejected = runNegativeControls(SATELLITE, "helloAck", observation)
  t.diagnostic(`handshake controls rejected: ${rejected.join(" | ")}`)
  assert.ok(rejected.length >= 3)
})

test("a greeted host answers ping and health and leaves with 0 on shutdown", async (t) => {
  const { stdout, code } = await rawSession(t, [
    HELLO,
    JSON.stringify({ type: "ping", id: 1 }),
    JSON.stringify({ type: "health", id: 2 }),
    JSON.stringify({ type: "shutdown", id: 3 }),
  ])
  const frames = stdout.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
  assert.deepEqual(frames[0]?.capabilities, [], "the beachhead grants NOTHING by default")
  assert.deepEqual(frames.slice(1).map((frame) => frame.type), ["pong", "health_report", "shutdown_ack"])
  assert.deepEqual(frames.slice(1).map((frame) => frame.id), [1, 2, 3])
  assert.equal(frames[2]?.status, "ready")
  assert.equal(code, 0)
})

test("a version-mismatched hello is a typed fatal and a non-zero exit", async (t) => {
  const { stdout, code } = await rawSession(t, [
    JSON.stringify({ type: "hello", protocolVersion: 99, client: "beachhead-test" }),
  ])
  assert.match(stdout, /"type":"fatal"/)
  assert.match(stdout, /protocol_version_unsupported/)
  assert.equal(code, 2)
})

test("anything before hello is refused as handshake_required, fatally", async (t) => {
  const { stdout, code } = await rawSession(t, [JSON.stringify({ type: "ping", id: 1 })])
  assert.match(stdout, /handshake_required/)
  assert.equal(code, 2)
})

test("an unknown message type is denied per-message and the session SURVIVES", async (t) => {
  const { stdout } = await rawSession(t, [
    JSON.stringify({ type: "hello", protocolVersion: 1, client: "raw" }),
    JSON.stringify({ type: "launch_model", id: 7 }),
    JSON.stringify({ type: "ping", id: 8 }),
    JSON.stringify({ type: "shutdown", id: 9 }),
  ])
  assert.match(stdout, /"type":"error"/)
  assert.match(stdout, /unknown_message_type/)
  assert.match(stdout, /"type":"pong"/, "session must survive the denied message")
})

test("a second handshake is refused by name, not mislabelled", async (t) => {
  const hello = JSON.stringify({ type: "hello", protocolVersion: 1, client: "raw" })
  const { stdout } = await rawSession(t, [hello, hello, JSON.stringify({ type: "ping", id: 4 })])
  assert.match(stdout, /handshake_already_complete/)
  assert.equal(stdout.match(/hello_ack/g)?.length, 1, "the session is negotiated exactly once")
  assert.match(stdout, /"type":"pong"/, "session must survive the refused re-handshake")
})

test("an oversized frame is a typed fatal, enforced during the read", async (t) => {
  const oversize = JSON.stringify({
    type: "hello",
    protocolVersion: 1,
    client: "x".repeat(NATIVE_MAX_FRAME_BYTES + 16),
  })
  const { stdout, code } = await rawSession(t, [oversize])
  assert.match(stdout, /frame_too_large/)
  assert.equal(code, 2)
})

// "The host can never outlive its client" is a claim about TIME. Asserting only the
// exit CODE lets a host that lingers for a minute -- or an hour -- pass, because the
// test simply waits for it. The bound is the whole invariant, so the bound is asserted.
const EOF_EXIT_BUDGET_MS = 2_000

test("stdin EOF makes the host exit PROMPTLY: it can never outlive its client", async (t) => {
  const { code, exitDelayMs } = await rawSession(t, [
    JSON.stringify({ type: "hello", protocolVersion: 1, client: "raw" }),
  ])
  assert.equal(code, 0)
  assert.ok(
    exitDelayMs < EOF_EXIT_BUDGET_MS,
    `host took ${exitDelayMs}ms to exit after stdin EOF (budget ${EOF_EXIT_BUDGET_MS}ms)`,
  )
})
