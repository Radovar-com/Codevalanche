/**
 * W2-H48 (3.ii) — the local Codex route's TRANSPORT BUDGET.
 *
 * WHAT HAPPENED. 2026-09-13, `run_421_857b1fe2`: Codex was pointed at the
 * loopback Responses facade with no `stream_idle_timeout_ms` of its own, so it
 * used its built-in 300 s. The model was still reading a ~40 KB harness prompt
 * with 26 of 27B layers on the GPU; the facade said nothing while it read;
 * Codex reconnected at exactly +300 s and again at +420 s, each reconnect
 * throwing away the prefill and starting it again. Seven of the turn's ten
 * minutes were those two restarts.
 *
 * WHAT THE BUDGET IS NOW. The facade re-states progress on a heartbeat
 * (`response.in_progress`, measured to be what codex.exe 0.154.0 actually
 * resets its idle timer on), so the idle timeout no longer has to cover a
 * prefill AT ALL — it has to cover a few missed heartbeats. That makes it
 * SHORTER than the vendor default, not longer: a stream that is genuinely dead
 * is now noticed in a minute instead of five, and a stream that is merely slow
 * is never cut at all.
 *
 * A timeout raised to paper over silence would be the wrong fix and is
 * explicitly refused here: the number is derived from the heartbeat that
 * carries the silence.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

const HEARTBEAT_ENV = "CODEVALANCHE_ENGINE_CONTROL_STREAM_KEEPALIVE_MS"
const repoRoot = path.resolve(import.meta.dirname, "../..")

test("the heartbeat this budget is derived from is the one the facade actually uses", () => {
  const runtime = readFileSync(
    path.join(
      repoRoot,
      // runtime.rs was split into runtime/*.rs; the heartbeat lives with the SSE writer.
      "desktop/native/rust/engine-host/codevalanche-engine-control/src/runtime/sse.rs",
    ),
    "utf8",
  )
  const start = runtime.indexOf("pub(crate) fn stream_keepalive_interval")
  const heartbeat = start < 0 ? "" : runtime.slice(start, runtime.indexOf("\n}\n", start) + 3)
  assert.ok(heartbeat.length > 0, "the facade still has a heartbeat function")
  const budget = readFileSync(
    path.join(repoRoot, "desktop/native/rust/codevalanche-agent-runtime/src/provider_routes/codex_home.rs"),
    "utf8",
  )
  const at = budget.indexOf("pub fn stream_idle_timeout_ms")
  const derived = at < 0 ? "" : budget.slice(at, budget.indexOf("\n}\n", at) + 3)
  assert.ok(derived.length > 0, "the budget is still derived in one function")
  for (const side of [heartbeat, derived]) {
    assert.ok(side.includes(`"${HEARTBEAT_ENV}"`), "both sides read the same heartbeat variable")
  }
  assert.ok(derived.includes(".unwrap_or(15_000)"), "both sides assume the same default")
  assert.ok(
    heartbeat.includes("const DEFAULT_MS: u64 = 15_000;"),
    "the named heartbeat stays at 15 s while disconnect detection uses a separate probe",
  )
})
