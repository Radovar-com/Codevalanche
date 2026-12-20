import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { openCodevalancheAgentDurableWriter } from "../../lib/agent/codevalancheAgentDurableWriterClient.ts"
import { CodevalancheDurableWriterError } from "../../lib/agent/codevalancheAgentDurableWriterProtocol.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { buildCodevalancheDesktopProcessLaunchPlan } from "../../lib/desktop/codevalancheDesktopProcessLaunchAuthority.ts"

for (const defect of ["wrong-sequence", "missing-commit", "timeout"] as const) test(`writer protocol never turns ${defect} into a durable ACK`, async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "upf-a01-protocol-"))
  const child = Object.assign(new EventEmitter(), { pid: 123456789, send: (_message: unknown, _done: (error: Error | null) => void) => {}, kill: (_signal: string) => true })
  child.kill = () => { queueMicrotask(() => child.emit("close", 1)); return true }
  child.send = (value, done) => {
    const request = value as { v: number; id: number; op: string }
    done(null)
    if (request.op === "open") queueMicrotask(() => child.emit("message", { v: 1, id: request.id, ok: true, result: { kind: "opened", processId: child.pid } }))
    else if (defect !== "timeout") queueMicrotask(() => child.emit("message", { v: 1, id: request.id, ok: true,
      result: defect === "missing-commit" ? { kind: "accepted" } : { kind: "committed", runId: "run-protocol", seq: 999, sha256: "a".repeat(64) } }))
  }
  const replacement = t.mock.method(childProcess, "spawn", () => child as never)
  syncBuiltinESMExports()
  t.after(() => { replacement.mock.restore(); syncBuiltinESMExports(); fs.rmSync(rootDir, { recursive: true, force: true }) })
  if (defect === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] })
  const writer = await openCodevalancheAgentDurableWriter({ rootDir, createdAt: "2026-10-15T05:00:00.000Z", leaseOwnerId: "fixture", workerFile: path.resolve("scratchpad/agent-journal-worker/worker.cjs"), timeoutMs: 50 })
  const input = { v: 1, runId: "run-protocol", seq: 1, ts: "2026-10-15T05:00:00.000Z", payloadV: 1, kind: "run.started", payload: {} } as CodevalancheAgentEvent
  const admitted = writer.tryAppend(input)
  assert.equal(admitted.status, "admitted")
  if (admitted.status !== "admitted") throw new Error("fixture admission refused")
  const rejection = assert.rejects(admitted.committed,
    error => error instanceof CodevalancheDurableWriterError && error.outcome === "unknown"
      && error.code === (defect === "timeout" ? "durable_writer_operation_timeout" : "durable_writer_reply_invalid"))
  if (defect === "timeout") t.mock.timers.tick(50)
  await rejection
  await assert.rejects(writer.flush())
  await assert.rejects(writer.close())
  assert.deepEqual(writer.tryAppend(input), { status: "refused", reason: "closed" })
})
test("the canonical journal-writer launch is direct Node and refuses a Windows batch launcher", () => {
  const plan = buildCodevalancheDesktopProcessLaunchPlan({ caller: "journal-writer", executable: process.execPath,
    args: [path.resolve("scratchpad/agent-journal-worker/worker.cjs"), "--durable-writer"] })
  assert.equal(plan.ok, true)
  if (plan.ok) { assert.equal(plan.spawnOptions.shell, false); assert.equal(plan.receipt.authority, "journal.persistence@current") }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "upf-a01-writer-launch-"))
  const file = path.join(root, "unsafe.cmd")
  fs.writeFileSync(file, "@echo off\r\n")
  try {
    assert.equal(buildCodevalancheDesktopProcessLaunchPlan({ caller: "journal-writer", executable: file, args: [], platform: "win32" }).ok, false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
