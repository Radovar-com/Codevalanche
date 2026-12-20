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

import {
  CODEVALANCHE_CODEX_LOCAL_STREAM_IDLE_TIMEOUT_ENV,
  CODEVALANCHE_LOCAL_ENGINE_STREAM_HEARTBEAT_ENV,
  buildCodevalancheCodexLocalEngineConfigToml,
  resolveCodevalancheCodexLocalStreamIdleTimeoutMs,
} from "../../lib/desktop/local-models/codexCliLocalEngineHome.ts"

const repoRoot = path.resolve(import.meta.dirname, "../..")

test("the loopback provider entry declares an idle timeout instead of inheriting 300 s", () => {
  const toml = buildCodevalancheCodexLocalEngineConfigToml({
    apiBaseUrl: "http://127.0.0.1:11540/v1",
    modelTag: "qwen3.8:27b",
    streamIdleTimeoutMs: 60_000,
  })
  assert.match(toml, /^stream_idle_timeout_ms = 60000$/mu)
  // Still only the provider's own wiring: no execution policy of Codevalanche's
  // making leaks in beside it.
  for (const forbidden of ["approval_policy", "sandbox_mode", "instructions"]) {
    assert.equal(toml.includes(forbidden), false)
  }
})

test("a BYOK vendor gateway is NOT given this engine's transport budget", () => {
  // The heartbeat that justifies the number is written by Codevalanche's own
  // facade. A vendor endpoint has no such heartbeat, so imposing a shorter
  // idle timeout on it would cut healthy remote streams for no reason.
  const toml = buildCodevalancheCodexLocalEngineConfigToml({
    apiBaseUrl: "https://api.vendor.example/v1",
    modelTag: "vendor-model",
    wireApi: "chat",
    providerLabel: "Vendor",
    apiKeyEnvKey: "VENDOR_API_KEY",
  })
  assert.equal(toml.includes("stream_idle_timeout_ms"), false)
})

test("the default is four heartbeats, floored at a minute, and follows the heartbeat", () => {
  assert.equal(resolveCodevalancheCodexLocalStreamIdleTimeoutMs({} as NodeJS.ProcessEnv), 60_000)
  assert.equal(
    resolveCodevalancheCodexLocalStreamIdleTimeoutMs({
      [CODEVALANCHE_LOCAL_ENGINE_STREAM_HEARTBEAT_ENV]: "30000",
    } as NodeJS.ProcessEnv),
    120_000,
    "a slower heartbeat widens the budget it justifies",
  )
  assert.equal(
    resolveCodevalancheCodexLocalStreamIdleTimeoutMs({
      [CODEVALANCHE_LOCAL_ENGINE_STREAM_HEARTBEAT_ENV]: "1000",
    } as NodeJS.ProcessEnv),
    60_000,
    "a very fast heartbeat does not shrink the budget below the floor",
  )
})

test("an operator override is honoured, and a malformed one never silently widens the budget", () => {
  assert.equal(
    resolveCodevalancheCodexLocalStreamIdleTimeoutMs({
      [CODEVALANCHE_CODEX_LOCAL_STREAM_IDLE_TIMEOUT_ENV]: "90000",
    } as NodeJS.ProcessEnv),
    90_000,
  )
  for (const bad of ["", "   ", "abc", "-1", "0", "99999999999"]) {
    assert.equal(
      resolveCodevalancheCodexLocalStreamIdleTimeoutMs({
        [CODEVALANCHE_CODEX_LOCAL_STREAM_IDLE_TIMEOUT_ENV]: bad,
      } as NodeJS.ProcessEnv),
      60_000,
      `\`${bad}\` falls back to the derived default rather than becoming one`,
    )
  }
})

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
  assert.ok(
    heartbeat.includes(`"${CODEVALANCHE_LOCAL_ENGINE_STREAM_HEARTBEAT_ENV}"`),
    "both sides read the same heartbeat variable",
  )
  assert.ok(
    heartbeat.includes("const DEFAULT_MS: u64 = 15_000;"),
    "the named heartbeat stays at 15 s while disconnect detection uses a separate probe",
  )
})
