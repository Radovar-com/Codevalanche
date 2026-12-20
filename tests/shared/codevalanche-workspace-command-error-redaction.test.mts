import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { mock, test } from "node:test"

const stdout = "API_KEY=" + "synthetic-output" + "\n"
const stderr = "TOKEN=" + "synthetic-diagnostic" + "\n"
const expectedStdout = "API_KEY=[REDACTED]\n"
const expectedStderr = "TOKEN=[REDACTED]\n"
const overflowTail = ".".repeat(128)
const modes = new Set(["fixture-timeout", "fixture-overflow", "fixture-signal", "fixture-exit"])

mock.module(new URL("../../lib/desktop/codevalancheUnixProcessGroupGuard.ts", import.meta.url).href, {
  namedExports: {
    spawnCodevalancheGuardedHarnessChild(binary: string) {
      assert.ok(modes.has(binary))
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      })
      queueMicrotask(() => {
        child.stderr.write(stderr)
        child.stdout.write(binary === "fixture-overflow" ? stdout + overflowTail : stdout)
        if (binary === "fixture-signal") child.emit("close", null, "SIGTERM")
        if (binary === "fixture-exit") child.emit("close", 7, null)
      })
      return child
    },
  },
})
mock.module(new URL("../../lib/codevalanche/workspace/workspaceProcessTree.ts", import.meta.url).href, {
  namedExports: {
    async stopCodevalancheWorkspaceProcessTree(child: EventEmitter) {
      child.emit("close", null, "SIGKILL")
    },
  },
})

const { runWorkspaceCommand } = await import("../../lib/codevalanche/workspace/workspaceCommandRunner.ts")
const execute = (binary: string, timeoutMs = 1000, maxBuffer = 1024) => runWorkspaceCommand({
  command: [binary],
  cwd: process.cwd(),
  sourceEnv: { NODE_ENV: "test" },
  timeoutMs,
  maxBuffer,
  captureOutputBytes: true,
})

type Receipt = {
  code: string | null
  signal?: string
  timedOut?: boolean
  outputExceeded?: boolean
  stdout: string
  stderr: string
  stdoutBytes: number
}

for (const fixture of [
  { type: "timeout", code: "WORKSPACE_COMMAND_TIMEOUT", timeout: 1, bytes: 1024 },
  { type: "overflow", code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", timeout: 1000, bytes: 64 },
  { type: "signal", code: null, timeout: 1000, bytes: 1024 },
]) {
  test("workspace " + fixture.type + " returns masked streams and keeps its receipt", async () => {
    await assert.rejects(execute("fixture-" + fixture.type, fixture.timeout, fixture.bytes), (error: unknown) => {
      assert.ok(error instanceof Error)
      const receipt = error as Error & Receipt
      assert.equal(receipt.code, fixture.code)
      assert.equal(receipt.timedOut, fixture.type === "timeout" ? true : undefined)
      assert.equal(receipt.outputExceeded, fixture.type === "overflow" ? true : undefined)
      assert.equal(receipt.signal, fixture.type === "signal" ? "SIGTERM" : undefined)
      assert.equal(receipt.stdoutBytes, Buffer.byteLength(stdout + (fixture.type === "overflow" ? overflowTail : "")))
      assert.equal(receipt.stderr, expectedStderr)
      assert.ok(receipt.stdout.startsWith(expectedStdout))
      return true
    })
  })
}

test("workspace nonzero exit still returns masked streams and the original byte count", async () => {
  const receipt = await execute("fixture-exit")
  assert.equal(receipt.exitCode, 7)
  assert.equal(receipt.stdout, expectedStdout)
  assert.equal(receipt.stderr, expectedStderr)
  assert.equal(receipt.stdoutBytes, Buffer.byteLength(stdout))
})