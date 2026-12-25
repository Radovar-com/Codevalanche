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
 * The handshake is graded by `readCodevalancheNativeHostHelloAck` — the same reader
 * the product uses to decide whether to accept a session — against the bytes the
 * real host actually wrote, and the harness re-runs this satellite's declared
 * negative controls on every grade, so no assertion here rests on a reader that
 * cannot say no.
 */

import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import {
  connectCodevalancheNativeHost,
  type CodevalancheNativeHostHello,
  CodevalancheNativeHostProtocolError,
  CODEVALANCHE_NATIVE_MAX_FRAME_BYTES,
  CODEVALANCHE_NATIVE_PROTOCOL_VERSION,
} from "../../lib/desktop/codevalancheNativeHostClient.ts"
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

async function connectTracked(t: TestContext, options: { args?: ReadonlyArray<string>, executablePath?: string } = {}) {
  const session = await connectCodevalancheNativeHost({
    executablePath: options.executablePath ?? hostExe,
    args: options.args,
    clientName: "beachhead-test",
  })
  t.after(() => session.kill())
  return session
}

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
  for (const frame of frames) host.write(`${frame}\n`)
  const closedStdinAt = Date.now()
  host.closeStdin()
  const code = await host.waitForExit("codevalanche-native-host (raw session)", 15_000)
  return { stdout: host.stdoutText(), code, exitDelayMs: Date.now() - closedStdinAt }
}

/**
 * A fake host written in JS, used to point the TS client at a host that speaks a
 * DIFFERENT protocol version. The real exe can only ever speak its own, so without
 * this the client half of version negotiation is untestable.
 */
function fakeHostArgs(ackVersion: number): ReadonlyArray<string> {
  const script = [
    "process.stdin.resume();",
    "process.stdout.write(JSON.stringify({",
    `type:"hello_ack",protocolVersion:${ackVersion},host:"fake-host",`,
    'hostVersion:"0.0.0",capabilities:[],pid:process.pid',
    '})+"\\n");',
  ].join("")
  return ["--input-type=module", "-e", script]
}

test("the REAL hello_ack the host writes is graded by the product's own reader", async (t) => {
  // The host is driven over its real stdio protocol and its actual handshake
  // bytes are graded — not a shape this test invented, and not the host's own
  // opinion of whether it conformed.
  const host = startSatelliteProcess(hostExe, [], { stdin: "pipe" })
  t.after(() => host.stop())
  host.write(`${JSON.stringify({ type: "hello", protocolVersion: CODEVALANCHE_NATIVE_PROTOCOL_VERSION, client: "conformance" })}\n`)
  const observation = await host.observeStdoutJsonLine("codevalanche-native-host hello_ack", 15_000)
  t.diagnostic(`host emitted: ${JSON.stringify(observation.value)}`)
  const hello = gradeObservation<CodevalancheNativeHostHello>(
    SATELLITE,
    "helloAck",
    observation,
    "the native host's handshake frame",
  )
  assert.equal(hello.protocolVersion, CODEVALANCHE_NATIVE_PROTOCOL_VERSION)
  assert.equal(hello.host, "codevalanche-native-host")
  assert.deepEqual([...hello.capabilities], [], "the beachhead grants NOTHING by default")
  assert.equal(hello.pid, host.child.pid, "the pid the host claims must be the pid this test spawned")

  // Discrimination made visible: the same reader rejects every declared way of
  // being wrong, derived from the frame the host really sent.
  const rejected = runNegativeControls(SATELLITE, "helloAck", observation)
  t.diagnostic(`handshake controls rejected: ${rejected.join(" | ")}`)
  assert.ok(rejected.length >= 3)
})

test("handshake succeeds and grants NOTHING by default", async (t) => {
  const session = await connectTracked(t)
  assert.equal(session.hello.protocolVersion, CODEVALANCHE_NATIVE_PROTOCOL_VERSION)
  assert.equal(session.hello.host, "codevalanche-native-host")
  assert.deepEqual([...session.hello.capabilities], [])
  assert.ok(session.hello.pid > 0)
  await session.ping()
  const health = await session.health()
  assert.equal(health.status, "ready")
  const exitCode = await session.shutdown()
  assert.equal(exitCode, 0)
})

test("a version-mismatched hello is a typed fatal and a non-zero exit", async (t) => {
  const { stdout, code } = await rawSession(t, [
    JSON.stringify({ type: "hello", protocolVersion: 99, client: "beachhead-test" }),
  ])
  assert.match(stdout, /"type":"fatal"/)
  assert.match(stdout, /protocol_version_unsupported/)
  assert.equal(code, 2)
})

// Version negotiation, the direction the real exe cannot demonstrate: a host that
// acks a version the client does not speak. Both a NEWER and an OLDER host must be
// refused -- "newer" is not "compatible", and neither is "older".
for (const hostVersion of [CODEVALANCHE_NATIVE_PROTOCOL_VERSION + 1, CODEVALANCHE_NATIVE_PROTOCOL_VERSION - 1]) {
  const label = hostVersion > CODEVALANCHE_NATIVE_PROTOCOL_VERSION ? "newer" : "older"
  test(`the client refuses a ${label} host rather than proceeding on a guess`, async (t) => {
    await assert.rejects(
      () => connectTracked(t, { executablePath: process.execPath, args: fakeHostArgs(hostVersion) }),
      (error: unknown) =>
        error instanceof CodevalancheNativeHostProtocolError && error.code === "protocol_version_unsupported",
      `a host acking protocolVersion ${hostVersion} must be refused`,
    )
  })
}

test("anything before hello is refused as handshake_required, fatally", async (t) => {
  const { stdout, code } = await rawSession(t, [JSON.stringify({ type: "ping", id: 1 })])
  assert.match(stdout, /handshake_required/)
  assert.equal(code, 2)
})

test("an unknown message type is denied per-message and the session SURVIVES", async (t) => {
  const session = await connectTracked(t)
  // Reach around the typed client on purpose: the wire must deny, the session must live.
  const { stdout } = await rawSession(t, [
    JSON.stringify({ type: "hello", protocolVersion: 1, client: "raw" }),
    JSON.stringify({ type: "launch_model", id: 7 }),
    JSON.stringify({ type: "ping", id: 8 }),
    JSON.stringify({ type: "shutdown", id: 9 }),
  ])
  assert.match(stdout, /"type":"error"/)
  assert.match(stdout, /unknown_message_type/)
  assert.match(stdout, /"type":"pong"/, "session must survive the denied message")
  await session.ping()
  await session.shutdown()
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
    client: "x".repeat(CODEVALANCHE_NATIVE_MAX_FRAME_BYTES + 16),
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

test("the typed client rejects with a typed error when the host dies mid-session", async (t) => {
  const session = await connectTracked(t)
  await session.ping()
  session.kill()
  await session.exited
  await assert.rejects(
    () => session.ping(),
    (error: unknown) =>
      error instanceof CodevalancheNativeHostProtocolError && error.code === "host_exited",
  )
})
