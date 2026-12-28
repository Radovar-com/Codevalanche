/**
 * Astra 103: a CLI line can be megabytes (a tool result with a whole file, a
 * command's aggregated output) and the pipe hands it over in small pieces.
 * The reader searched and measured the whole unfinished line on
 * every piece, so one 7 MB line in 8 KB pieces blocked the server for about
 * 3 s. Only the new piece is searched now, and the line still arrives whole.
 */
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import test from "node:test"

import { CodevalancheDesktopCodexCliAppServerSession, type CodevalancheDesktopCodexCliAppServerChild } from "../../tools/codex-pack/codevalancheDesktopCodexCliAppServerProcess.ts"

const LONG_TEXT = `${"0123456789abcdef".repeat(6 * 65_536)}END-OF-LONG-LINE`

function pieces(text: string, size: number) {
  const out: string[] = []
  for (let at = 0; at < text.length; at += size) out.push(text.slice(at, at + size))
  return out
}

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
    child, terminateProcessTree: () => true, onFatal: error => errors.push(error),
  })
  try {
    const answers = ["model/list", "account/read"].map(method => session.request(method, {}).then(result => { received.push(result) }))
    const stream = [LONG_TEXT, "after"].map((result, index) => `${JSON.stringify({ id: index + 1, result })}\n`).join("")
    const started = performance.now()
    for (const piece of pieces(stream, 4096)) child.stdout.emit("data", Buffer.from(piece))
    const elapsedMs = performance.now() - started
    await Promise.all(answers)
    assert.deepEqual(errors, [])
    assert.deepEqual(received, [LONG_TEXT, "after"])
    assert.ok(elapsedMs < 1_500, `reading took ${Math.round(elapsedMs)} ms`)
  } finally { await session.dispose() }
})
