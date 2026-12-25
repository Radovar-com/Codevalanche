import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import test from "node:test"

const history = [
  "[Earlier conversation history]",
  '{"role":"user","createdAt":"2026-12-24T16:45:42.976Z","text":"salut VECHI-1"}',
  '{"role":"assistant","createdAt":"2026-12-24T16:45:47.121Z","text":"Am primit VECHI-1"}',
  "[End of earlier conversation history]",
  "",
  "",
].join("\n")

for (const [label, text, expected] of [
  ["after an upgrade", history + "salut NOU-2", "Am primit NOU-2"],
  ["without a marker in this turn", history + "salut", "Am primit mesajul"],
  ["with a previous long task", history.replace("salut VECHI-1", "LUCREAZA MUT OLD") + "salut TUR-3", "Am primit TUR-3"],
  ["without history", "salut RAPID-1", "Am primit RAPID-1"],
  ["with a current long task", history + "LUCREAZA MUT NEXT", "TERMINAT NEXT"],
  ["with an unmatched closing line", "salut ACUM-1\n[End of earlier conversation history]\n\nLATER-2", "Am primit ACUM-1"],
] as const) {
  test("daily CLI answers only the current request " + label, { timeout: 15_000 }, async t => {
    const dir = mkdtempSync(path.join(tmpdir(), "daily-reply-"))
    const cli = path.join(dir, "claude-fals.mjs")
    copyFileSync(new URL("../../teste/zilnic/claude-fals.mjs", import.meta.url), cli)
    mkdirSync(path.join(dir, "comenzi"))
    for (const id of ["OLD", "NEXT"]) writeFileSync(path.join(dir, "comenzi", "gata-" + id), "")
    const child = spawn(process.execPath, [cli], {
      cwd: dir, windowsHide: true, signal: t.signal, env: {},
      stdio: ["pipe", "pipe", "inherit"],
    })
    const closed = once(child, "close")
    t.after(async () => {
      child.stdin.end()
      const [code] = await closed
      rmSync(dir, { recursive: true, force: true })
      assert.equal(code, 0)
    })
    const lines = createInterface({ input: child.stdout })
    const answers: string[] = []
    const results: string[] = []
    child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }) + "\n")
    for await (const line of lines) {
      const row = JSON.parse(line)
      if (row.type === "assistant") answers.push(row.message.content[0].text)
      if (row.type === "result") {
        results.push(row.result)
        child.stdin.end()
      }
    }
    const log = readFileSync(path.join(dir, "jurnal.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line))
    assert.deepEqual(log.filter(row => row.fel === "mesaj").map(row => row.text), [text])
    assert.deepEqual(answers, [expected])
    assert.deepEqual(results, [expected])
  })
}
