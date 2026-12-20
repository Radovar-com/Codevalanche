/**
 * Astra 103: a CLI line can be megabytes (a tool result with a whole file, a
 * command's aggregated output) and the pipe hands it over in small pieces.
 * Both readers searched, and Codex also measured, the whole unfinished line on
 * every piece, so one 7 MB line in 8 KB pieces blocked the server for about
 * 3 s. Only the new piece is searched now, and the line still arrives whole.
 */
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import test from "node:test"

import { createClaudeCliStreamCollector } from "../../compat/motor-node/retained-claude/lib/desktop/claudeCliStreamCollector.ts"
import { CodevalancheDesktopCodexCliAppServerSession, type CodevalancheDesktopCodexCliAppServerChild } from "../../lib/desktop/codevalancheDesktopCodexCliAppServerProcess.ts"

const SESSION = "0d6f1d1e-1111-4bd9-9d54-3a3d4c2a1f00"
const MODEL = "claude-sonnet-5"
const LONG_TEXT = `${"0123456789abcdef".repeat(6 * 65_536)}END-OF-LONG-LINE`

function pieces(text: string, size: number) {
  const out: string[] = []
  for (let at = 0; at < text.length; at += size) out.push(text.slice(at, at + size))
  return out
}

test("Claude: a 6 MB line in 4 KB pieces is read in linear time and arrives whole", () => {
  const stdout: string[] = []
  const collector = createClaudeCliStreamCollector({ started() {}, stdout(chunk) { stdout.push(chunk) }, stderr() {}, evidence() {}, exited() {} },
    { expectedIdentity: { modelId: MODEL, sessionId: SESSION, abort() {} } })
  const line = (event: Record<string, unknown>) => `${JSON.stringify({ parent_tool_use_id: null, session_id: SESSION, ...event })}\n`
  collector.ingestStdout(line({ type: "system", subtype: "init", model: MODEL, session_id: SESSION }))
  const stream = line({ type: "assistant", message: { id: "msg_long", role: "assistant", model: MODEL, content: [{ type: "text", text: LONG_TEXT }] } })
    + line({ type: "assistant", message: { id: "msg_after", role: "assistant", model: MODEL, content: [{ type: "text", text: "after" }] } })
  const started = performance.now()
  for (const piece of pieces(stream, 4096)) collector.ingestStdout(piece)
  const elapsedMs = performance.now() - started
  collector.finalize({ emitDone: false })
  const written = stdout.join("")
  assert.ok(written.includes("END-OF-LONG-LINE"), "the long line was parsed")
  assert.ok(written.indexOf("after") > written.indexOf("END-OF-LONG-LINE"), "the next line follows it")
  assert.ok(elapsedMs < 1_500, `reading took ${Math.round(elapsedMs)} ms`)
})

class Child extends EventEmitter implements CodevalancheDesktopCodexCliAppServerChild {
  readonly pid = 7_303
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  kill() { queueMicrotask(() => this.emit("close", null, null)); return true }
}

test("Codex: a 6 MB line in 4 KB pieces is read in linear time and arrives whole", async () => {
  const child = new Child()
  const received: unknown[] = []
  const errors: Error[] = []
  const session = new CodevalancheDesktopCodexCliAppServerSession({
    executablePath: "codex", args: [], cwd: process.cwd(), env: {}, platform: process.platform,
    child, terminateProcessTree: () => true, onNotification: (_method, params) => { received.push(params) }, onFatal: error => errors.push(error),
  })
  try {
    const stream = `${JSON.stringify({ method: "event", params: LONG_TEXT })}\n${JSON.stringify({ method: "after", params: "after" })}\n`
    const started = performance.now()
    for (const piece of pieces(stream, 4096)) child.stdout.emit("data", Buffer.from(piece))
    const elapsedMs = performance.now() - started
    assert.deepEqual(errors, [])
    assert.deepEqual(received, [LONG_TEXT, "after"])
    assert.ok(elapsedMs < 1_500, `reading took ${Math.round(elapsedMs)} ms`)
  } finally { await session.dispose() }
})
