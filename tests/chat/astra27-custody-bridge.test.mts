import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"

const source = (path: string) => getEnvironment().ASTRA_CUSTODY_WIRING_BEFORE === "1"
  ? execFileSync("git", ["show", "08c54958:desktop/src-tauri/" + path], { encoding: "utf8" })
  : readFileSync("desktop/src-tauri/" + path, "utf8")

test("the private Studio decision uses exactly two registered commands and an unwrapped binary frame", async () => {
  const calls: [string, unknown][] = []
  const window = {
    __TAURI_INTERNALS__: {
      invoke(name: string, value: unknown) { calls.push([name, value]); return Promise.resolve(true) },
      transformCallback() { return 1 },
    },
  } as Record<string, any>
  const program = source("src/desktop-host-bridge.js")
    .replaceAll("__RENDERER_DRAWS_CONTROLS__", "true")
    .replaceAll("__MOBILE_BRIDGE_AVAILABLE__", "false")
    .replaceAll("__STRIP_HEIGHT__", "36")
  runInNewContext(program, { window, console, URL })
  const api = window.codevalancheCustody
  assert.ok(api, "Studio needs its dedicated response channel")
  assert.equal(Object.isFrozen(api), true)
  assert.deepEqual(Object.keys(api).sort(), ["answer", "pending"])
  assert.equal(window.codevalancheDesktop.custody, undefined)
  const scope = { tenantId: "t", userId: "u", workspaceId: "p", conversationId: "chat", runId: "r" }
  const bytes = new Uint8Array([0, 0, 0, 2, 123, 125])
  calls.length = 0
  await api.pending(scope)
  await api.answer(bytes)
  const names = ["studio_custody_answer", "studio_custody_pending"]
  assert.deepEqual(calls.map(([cmd]) => cmd), names.slice().reverse())
  assert.equal((calls[0]![1] as { scope: unknown }).scope, scope)
  assert.equal(calls[1]![1], bytes)
  for (const path of ["build.rs", "permissions/desktop-host.toml", "src/lib.rs"]) {
    assert.deepEqual(source(path).match(/studio_custody_[a-z_]+/g)?.sort(), names, path)
  }
})
