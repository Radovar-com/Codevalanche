import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import test from "node:test"


type ProbeFrame = {
  type: string
  session_id: string
  event?: { type: string; delta?: { type: string; text?: string } }
  message?: { stop_reason?: string; content?: Array<{ type: string; text?: string }> }
}

/** What the turn wrote: every text block, whole frame or deltas, once each and in order. */
function answerOf(frames: readonly ProbeFrame[]): string {
  const blocks: string[] = []
  for (const frame of frames) {
    const delta = frame.event?.delta?.text
    if (delta) blocks.push(delta)
    for (const block of frame.message?.content ?? []) if (block.type === "text" && block.text && !blocks.includes(block.text)) blocks.push(block.text)
  }
  return blocks.join("\n\n")
}

test("B3's probe streams a collector-visible final answer while the delayed turn is still live", async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "codevalanche-b3-double-"))
  const sessionId = "0d6f1d1e-4444-4bd9-9d54-3a3d4c2a1f00"
  const frames: ProbeFrame[] = []
  const child = spawn(process.execPath, [
    path.resolve(import.meta.dirname, "../../scripts/probes/lib/harness-double/claude-code-double.mjs"),
    "--model", "claude-sonnet-5", "--session-id", sessionId,
  ], { cwd: fixture, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
  const ended = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", resolve)
  })
  let resolveAnswer!: () => void
  const answerReceived = new Promise<void>((resolve) => { resolveAnswer = resolve })
  const lines = createInterface({ input: child.stdout })
  lines.on("line", (line) => {
    const frame = JSON.parse(line) as ProbeFrame
    frames.push(frame)
    if (frame.event?.delta?.text === "Wrote fixture.txt.") resolveAnswer()
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await ended.catch(() => {})
    lines.close()
    assert.ok(path.basename(fixture).startsWith("codevalanche-b3-double-"))
    await rm(fixture, { recursive: true, force: true })
  })
  child.stdin.end(`${JSON.stringify({ type: "user", message: { role: "user", content: "[probe effect=fixture.txt reply-delay-ms=1000 stream-reply-before-delay=1]" } })}\n`)
  await Promise.race([answerReceived, ended.then(() => { throw new Error("probe_finished_without_streamed_answer") })])
  // Lot fidelitate F1: the double's tool message ("Writing fixture.txt." beside
  // its Write call) is a text block the turn wrote too; it was left out only
  // because it arrived as a whole frame instead of as deltas.
  assert.equal(answerOf(frames), "Writing fixture.txt.\n\nWrote fixture.txt.")
  assert.equal(frames.some((frame) => frame.type === "result"), false, "the live answer must precede the terminal result")
  assert.equal(frames.some((frame) => frame.message?.stop_reason === "end_turn"), false, "the final assistant frame is also held until after the delay")
  assert.equal(await ended, 0)
  assert.equal(frames.filter((frame) => frame.event?.type === "message_start").length, 1)
  assert.equal(frames.filter((frame) => frame.event?.delta?.text === "Wrote fixture.txt.").length, 1)
  assert.equal(frames.filter((frame) => frame.type === "result").length, 1)
  assert.ok(frames.every((frame) => frame.session_id === sessionId))
  assert.equal((await readFile(path.join(fixture, "fixture.txt"), "utf8")).trim().split("\n").length, 1)
})

test("the probe keeps its answer behind reply-delay-ms when the streaming directive is absent", async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "codevalanche-b3-double-"))
  const ledgerPath = path.join(fixture, "ledger.jsonl")
  const sessionId = "0d6f1d1e-5555-4bd9-9d54-3a3d4c2a1f00"
  const frames: ProbeFrame[] = []
  let firstAnswerAt = 0
  const child = spawn(process.execPath, [
    path.resolve(import.meta.dirname, "../../scripts/probes/lib/harness-double/claude-code-double.mjs"),
    "--model", "claude-sonnet-5", "--session-id", sessionId, "--probe-ledger", ledgerPath,
  ], { cwd: fixture, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
  const ended = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", resolve)
  })
  const lines = createInterface({ input: child.stdout })
  lines.on("line", (line) => {
    const frame = JSON.parse(line) as ProbeFrame
    frames.push(frame)
    if (frame.event?.delta?.text === "Wrote fixture.txt." && !firstAnswerAt) firstAnswerAt = Date.now()
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await ended.catch(() => {})
    lines.close()
    assert.ok(path.basename(fixture).startsWith("codevalanche-b3-double-"))
    await rm(fixture, { recursive: true, force: true })
  })
  child.stdin.end(`${JSON.stringify({ type: "user", message: { role: "user", content: "[probe effect=fixture.txt reply-delay-ms=1000]" } })}\n`)
  assert.equal(await ended, 0)
  const ledger = (await readFile(ledgerPath, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { at: string; event: string })
  const effect = ledger.find(entry => entry.event === "effect.written")
  assert.ok(effect)
  assert.ok(firstAnswerAt - Date.parse(effect.at) >= 900, "without the opt-in, the reply must remain behind its one-second delay")
  // Lot fidelitate F1: every text block of the turn, the tool message's too.
  assert.equal(answerOf(frames), "Writing fixture.txt.\n\nWrote fixture.txt.")
})
