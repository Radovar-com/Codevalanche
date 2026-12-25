import assert from "node:assert/strict"
import test from "node:test"
import { runCodevalancheDesktopCodexRuntimePackInstall } from "../../app/studio/settings/_components/codevalancheDesktopCliMaintenanceActions.ts"
import { createCodevalancheDesktopCliAutoUpdateLifecycle, readCodevalancheDesktopCliAutoUpdateApplyResult } from "../../lib/desktop/codevalancheDesktopCliAutoUpdateLifecycle.ts"

// When the background update asks the native host again after a refusal. This is
// the decision only: what the host downloads, activates and runs is proven in
// tests/local-models/fn2-codex-engine-update.rs. The answers are the host's own.

const MINUTE = 60_000
const offer = (target: string) => ({ freshness: { source: "live" }, providers: [{ cli: {
  cliId: "codex", qualifiedTarget: target, installableNewer: true, updateRoute: { kind: "codevalanche_release" },
  recommendation: { source: "manifest", status: "accepted", canActivate: true },
} }] }) as never

test("a failed Codex update waits longer each time, a busy one is no failure, and a newer version is not held back", async () => {
  let now = 0, target = "0.180.0", answer = { status: 503, error: "archive_invalid" }
  const sent: unknown[] = [], failed: unknown[] = []
  const host = async (_: string, init?: { readonly body?: unknown }) => {
    sent.push(JSON.parse(String(init?.body)))
    const ok = answer.status === 200
    return { ok, json: async () => ({ ok, statusCode: answer.status, ...(ok ? {} : { error: answer.error }) }) }
  }
  const lifecycle = createCodevalancheDesktopCliAutoUpdateLifecycle({
    now: () => now, intervalMs: MINUTE, readEnabled: async () => ({ ok: true, enabled: true }), readInventory: async () => offer(target), readInUse: async () => false,
    apply: async candidate => readCodevalancheDesktopCliAutoUpdateApplyResult(candidate, await runCodevalancheDesktopCodexRuntimePackInstall(host as never, "manifest")),
    onFailed: ({ code, count, retryAtMs }) => failed.push([code, count, (retryAtMs - now) / MINUTE]),
  })
  const after = async (minutes: number) => { now += minutes * MINUTE; const asked = sent.length; await lifecycle.tick(); return sent.length - asked }
  assert.equal(await after(1), 1)
  assert.deepEqual(sent, [{ action: "install", packId: "codex-cli-win32-x64", from: "manifest" }])
  assert.equal(await after(29), 0, "not asked again before its time")
  answer = { status: 503, error: "canary_failed" }
  assert.equal(await after(1), 1)
  assert.equal(await after(59), 0)
  answer = { status: 409, error: "cli_update_cli_in_use" }
  assert.equal(await after(1), 1)
  assert.deepEqual(failed, [["archive_invalid", 1, 30], ["canary_failed", 2, 60]])
  answer = { status: 503, error: "runtime_pack_offline" }
  assert.equal(await after(2), 1, "a busy answer waits minutes")
  assert.deepEqual(failed.at(-1), ["runtime_pack_offline", 3, 120])
  target = "0.181.0"; answer = { status: 200, error: "" }
  assert.equal(await after(1), 1, "another version starts afresh")
  assert.equal(await after(600), 0, "installed once")
  assert.equal(failed.length, 3)
})
