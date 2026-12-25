// L1b2: the `subagent.control` run-trace step (`controlCodexCliSubagent`,
// lib/desktop/codexCliSubagentControl.ts, through `traceCodevalancheRun`,
// lib/desktop/codevalancheDesktopRunTrace.ts), for
// codevalanche-agent-runtime/src/run_trace.rs and the POST
// `runs/[runId]/subagents` route.
//
// Runs Node's real control over a scratch user-data folder and records the
// exact line each outcome appends to `logs/run-trace.log` (its ISO time
// replaced by "<time>"): a run without a live control (`run_not_live`), and a
// registered control that applies or refuses. The child id is traced as sent
// (untrimmed, any text).
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

assert.equal(process.version, "v24.24.0")
const userData = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "subagent-trace-oracle-")))
process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR = userData
const { controlCodexCliSubagent, registerCodexCliSubagentControl } = await import("../../tests/_legacy_oracles/codexCliSubagentControl.ts")
const log = path.join(userData, "logs", "run-trace.log")
const settle = async () => { for (let i = 0; i < 50 && !fs.existsSync(log); i++) await new Promise((r) => setTimeout(r, 10)); await new Promise((r) => setTimeout(r, 30)) }

type Result = { ok: true } | { ok: false, error: "run_not_live" | "child_unknown" | "child_not_running" | "message_empty" | "turn_rejected" }
const cases: Array<{ id: string, runId: string, input: { action: "stop", childId: string } | { action: "message", childId: string, message: string, messageId: string }, control?: Result }> = [
  { id: "not-live-stop", runId: "run_a", input: { action: "stop", childId: "thread-1" } },
  { id: "not-live-message", runId: "run_a", input: { action: "message", childId: "  thread \"2\" ✓ ", message: "hi", messageId: "m1" } },
  { id: "applied-message", runId: "run_b", input: { action: "message", childId: "thread-3", message: "go on", messageId: "m2" }, control: { ok: true } },
  { id: "refused-stop", runId: "run_b", input: { action: "stop", childId: "thread-4" }, control: { ok: false, error: "child_not_running" } },
  { id: "unknown-child", runId: "run_b", input: { action: "stop", childId: "thread\n5" }, control: { ok: false, error: "child_unknown" } },
]
const out = []
try {
  for (const c of cases) {
    fs.rmSync(log, { force: true })
    const release = c.control ? registerCodexCliSubagentControl(c.runId, async () => c.control!) : () => {}
    const result = await controlCodexCliSubagent(c.runId, c.input)
    release()
    await settle()
    const lines = fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
    assert.equal(lines.length, 1)
    const record = JSON.parse(lines[0])
    assert.match(record.time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u)
    out.push({ ...c, result, line: lines[0].replace(record.time, "<time>") })
  }
} finally { fs.rmSync(userData, { recursive: true, force: true }) }
fs.writeFileSync("tests/fixtures/fn3-agent-runtime/subagent-trace-node.json", JSON.stringify({ relativePath: "logs/run-trace.log", cases: out }, null, 1) + "\n")
console.log(JSON.stringify({ cases: out.length }))
