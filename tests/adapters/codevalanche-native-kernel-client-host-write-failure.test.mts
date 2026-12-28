/**
 * The kernel client's write path, when the pipe under it breaks.
 *
 * DEFECT: `connectCodevalancheKernelHost` wrote request frames into
 * `child.stdin` and attached no `error` listener to it. A socket that emits
 * `'error'` with no listener does not return the error to anybody -- Node
 * throws it, out of band, from wherever the emit happened. Nothing routed it
 * into the protocol failure path, so the in-flight request was left hanging on
 * its own timeout while the failure surfaced as an unhandled exception that
 * only Next's global handler happened to absorb.
 *
 * Every sibling client in `lib/desktop` already guards this seam --
 * `codevalancheDesktopAutomationDeliveryClient` fails the request with
 * `host_write_failed`, `acpTransport` and the Codex app-server route it into
 * their stream-error handlers. This suite is the one that was missing.
 *
 * WHY A MOCKED CHILD, AND WHY ITS OWN FILE. The failure is "the write end of
 * the pipe reports an error", which on Windows cannot be produced on demand
 * from a real child: closing the host's read end (`process.stdin.destroy()`)
 * leaves the parent's writes succeeding into the OS buffer, and killing the
 * host races `host_exited` against the write. A fake child emits exactly the
 * event under test, at exactly the frame under test. `mock.module` has to be in
 * place before the module under test is loaded, so it cannot share a file with
 * the suite that spawns a real host.
 */
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test, { mock } from "node:test"

const realChildProcess = await import("node:child_process")

type FakeKernelChild = {
  readonly stdin: EventEmitter & { write(line: string): boolean }
  readonly stdout: EventEmitter
  readonly stderr: EventEmitter
  readonly killed: () => boolean
  /** Emit an EPIPE on stdin once `count` more frames have been written. */
  failStdinAfterWrites(count: number): void
  kill(): void
  on(event: string, listener: (...args: unknown[]) => void): FakeKernelChild
}

let lastSpawnedChild: FakeKernelChild | null = null

mock.module("node:child_process", {
  exports: {
    ...realChildProcess,
    spawn: () => {
      lastSpawnedChild = createFakeKernelChild()
      return lastSpawnedChild
    },
  },
})

const {
  CODEVALANCHE_KERNEL_API_VERSION,
  CODEVALANCHE_KERNEL_BULK_PROTOCOL_VERSION,
  CODEVALANCHE_KERNEL_MAX_FRAME_BYTES,
  CodevalancheKernelProtocolError,
  connectCodevalancheKernelHost,
} = await import("../../lib/desktop/codevalancheNativeKernelClient.ts")

/**
 * Larger than one frame, so the client takes the bulk path and the break lands
 * on a chunk in the middle of the payload rather than on its first byte.
 */
const BULK_PAYLOAD = "x".repeat(CODEVALANCHE_KERNEL_MAX_FRAME_BYTES)

function createFakeKernelChild(): FakeKernelChild {
  const events = new EventEmitter()
  const stdin = new EventEmitter() as EventEmitter & { write(line: string): boolean }
  const stdout = new EventEmitter()
  const stderr = new EventEmitter()
  let killed = false
  let writesUntilFailure: number | null = null
  let failed = false

  stdin.write = (line: string) => {
    const frame = JSON.parse(line) as { type?: string }
    if (frame.type === "hello") {
      // Answer the handshake so the session is fully established before the
      // pipe breaks: the defect is about a live session losing its write end,
      // not about a host that never came up.
      setImmediate(() => stdout.emit("data", Buffer.from(`${JSON.stringify({
        type: "hello_ack",
        protocolVersion: 1,
        apiVersion: CODEVALANCHE_KERNEL_API_VERSION,
        bulkProtocolVersion: CODEVALANCHE_KERNEL_BULK_PROTOCOL_VERSION,
        concurrentWorkers: 2,
        host: "fake-kernel-host",
        hostVersion: "0.0.0",
        capabilities: ["text_compute"],
        mutating: false,
        pid: 4242,
      })}\n`, "utf8")))
      return true
    }
    if (writesUntilFailure !== null && !failed) {
      writesUntilFailure -= 1
      if (writesUntilFailure <= 0) {
        failed = true
        // Asynchronous, exactly as a real socket reports a broken pipe: the
        // synchronous write returns first and the error arrives after it.
        setImmediate(() => {
          const error = new Error("write EPIPE") as NodeJS.ErrnoException
          error.code = "EPIPE"
          error.syscall = "write"
          stdin.emit("error", error)
        })
        return false
      }
    }
    return true
  }

  const child = {
    stdin,
    stdout,
    stderr,
    killed: () => killed,
    failStdinAfterWrites: (count: number) => { writesUntilFailure = count },
    kill: () => {
      killed = true
      setImmediate(() => events.emit("exit", null))
    },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      events.on(event, listener)
      return child
    },
  } as FakeKernelChild
  return child
}

async function connectFakeSession() {
  const session = await connectCodevalancheKernelHost({
    executablePath: "fake-kernel-host",
    clientName: "kernel-stdin-failure-test",
    capabilities: ["text_compute"],
  })
  assert.ok(lastSpawnedChild, "the fake spawn must have been used")
  return { session, child: lastSpawnedChild }
}

/** Anything Node throws out of band while the case runs. */
function captureUncaught(t: { after(fn: () => void): void }): unknown[] {
  const caught: unknown[] = []
  const listener = (error: unknown) => caught.push(error)
  process.on("uncaughtException", listener)
  t.after(() => process.off("uncaughtException", listener))
  return caught
}

test("a broken write end fails the in-flight request instead of throwing out of band", async (t) => {
  const { session, child } = await connectFakeSession()
  const uncaught = captureUncaught(t)

  // Break on the second frame of the transfer: the payload is already going
  // out when the host's read end disappears.
  child.failStdinAfterWrites(2)
  const settled = await session.request(
    { type: "textApplyPatch", target: BULK_PAYLOAD, diff: BULK_PAYLOAD },
    2_000,
  ).then(() => "resolved" as const, (error: unknown) => error)

  assert.ok(
    settled instanceof CodevalancheKernelProtocolError,
    `the request must settle as a typed protocol failure, got ${String(settled)}`,
  )
  assert.equal(
    settled.code,
    "host_write_failed",
    "a write that failed must be reported as a write failure, not as a timeout",
  )
  assert.match(settled.message, /EPIPE/, "the refusal must carry what the socket actually said")

  // The assertion the defect is really about: nothing escaped into the process.
  assert.deepEqual(
    uncaught.map((error) => (error instanceof Error ? error.message : String(error))),
    [],
    "an unlistened 'error' on child.stdin is thrown out of band; nothing may reach the process",
  )
})

test("a session whose write end broke refuses later requests rather than pretending to send them", async (t) => {
  const { session, child } = await connectFakeSession()
  const uncaught = captureUncaught(t)

  child.failStdinAfterWrites(1)
  await session.request({ type: "textApplyPatch", target: "a", diff: "b" }, 2_000).catch(() => {})

  const later = await session.request({ type: "textApplyPatch", target: "c", diff: "d" }, 2_000)
    .then(() => "resolved" as const, (error: unknown) => error)
  assert.ok(later instanceof CodevalancheKernelProtocolError)
  assert.equal(later.code, "host_write_failed")
  assert.deepEqual(uncaught, [])
})
