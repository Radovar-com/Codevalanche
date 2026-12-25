import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"
import { generateDesktopHost } from "../../scripts/contracts/generate-desktop-host.mjs"

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replace(/\r\n/g, "\n")
const output = "lib/generated/contracts/desktop-host/index.ts"
const commandFile = "desktop/src-tauri/src/commands/mod.rs"
function change(file: string, before: string, after: string) {
  return generateDesktopHost((path: string) => {
    const source = read(path)
    if (path !== file) return source
    assert.ok(source.includes(before), before)
    return source.replace(before, after)
  })
}

test("the Studio permission set and the registered Rust commands pin the generated arguments", () => {
  const commands = generateDesktopHost()
  assert.equal(commands, read(output))
  const manifest = read("desktop/src-tauri/build.rs").split("AppManifest::new().commands(&[")[1]!.split("]")[0]!
  const registered = [...manifest.matchAll(/"(\w+)"/g)].map(match => match[1]!)
  const eligible = registered.filter(name => !/^(playlist_|updates_|account_auth_|computer_use_)/.test(name))
  const keys = [...commands.matchAll(/^  (\w+): \{ args:/gm)].map(match => match[1])
  assert.deepEqual(keys, eligible.sort())
  assert.match(commands, /open_workspace_in_editor: \{ args: \{ path: string; editor: string \}; result: ActionResult \}/)
  assert.match(commands, /type ActionResult = \{ ok: boolean; error\?: string; url\?: string \}/)
  assert.match(commands, /pty_write: .*CodevalancheDesktopHostPtyWriteRequest/)
  assert.match(commands, /host_load_snapshot: \{ args: \{ request: null \}/)
  assert.match(commands, /window_minimize: \{ args: undefined;/)
})

test("a missing or retyped Rust field changes the contract and a broken adapter is rejected", () => {
  const signature = "    path: String,\n    editor: String,"
  const removed = change(commandFile, signature, "    path: String,")
  const retyped = change(commandFile, signature, "    path: String,\n    editor: bool,")
  assert.doesNotMatch(removed, /open_workspace_in_editor: .*editor:/)
  assert.match(retyped, /open_workspace_in_editor: .*editor: boolean/)
  assert.notEqual(removed, read(output))
  assert.notEqual(retyped, read(output))
  assert.throws(() => change("desktop/src-tauri/src/host_bridge.rs", 'pty_write => ("pty.write"', 'pty_write => ("pty.close"'), /Desktop path mismatch/)
  assert.throws(() => change("desktop/src-tauri/src/desktop-host-bridge.js", "call('pty_write'", "call('pty_write_other'"), /Missing Studio call pty_write/)
})

test("the browser agent carries the renderer request through the registered Rust wrapper", async () => {
  const calls: unknown[] = []
  const window = {
    __TAURI_INTERNALS__: {
      transformCallback: () => 0,
      invoke: async (name: string, args: unknown) => { calls.push([name, structuredClone(args)]) },
    },
  }
  runInNewContext(read("desktop/src-tauri/src/desktop-host-bridge.js"), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 32, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const api = Reflect.get(window, "codevalancheDesktop")
  const request = { action: "list", workspaceId: "fixture" }
  await api.userBrowser.agent(request)
  assert.deepEqual(calls, [["user_browser_agent", { request }]])
})

test("Studio file actions keep the Tauri argument names and reject malformed results", async () => {
  const { openCodevalancheStudioPathInEditor, readCodevalancheStudioInstalledEditors, revealCodevalancheStudioPath } =
    await import("../../app/studio/_components/codevalancheStudioFileExternalActions.ts")
  const calls: unknown[] = []
  let reply: unknown
  const window = {
    __TAURI_INTERNALS__: {
      transformCallback: () => 0,
      invoke: async (name: string, args: unknown) => {
        calls.push([name, structuredClone(args)])
        return reply
      },
    },
  }
  runInNewContext(read("desktop/src-tauri/src/desktop-host-bridge.js"), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 32, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const original = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { value: window, configurable: true })
  try {
    const path = "/fixture/project"
    reply = { ok: true, editors: ["vscode"] }
    assert.deepEqual(await readCodevalancheStudioInstalledEditors(), ["vscode"])
    reply = { ok: true }
    assert.deepEqual(await openCodevalancheStudioPathInEditor(path, "vscode"), { status: "opened" })
    assert.deepEqual(await revealCodevalancheStudioPath(path, path), { status: "opened" })
    assert.deepEqual(calls, [
      ["list_workspace_editors", undefined],
      ["open_workspace_in_editor", { path, editor: "vscode" }],
      ["reveal_workspace", { path }],
    ])
    for (reply of [{ ok: true }, { ok: true, editors: "vscode" }]) {
      assert.equal(await readCodevalancheStudioInstalledEditors(), null)
    }
    for (reply of [{}, { ok: "true" }]) {
      assert.equal((await openCodevalancheStudioPathInEditor(path, "vscode")).status, "failed")
      assert.equal((await revealCodevalancheStudioPath(path, path)).status, "failed")
    }
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original)
    else Reflect.deleteProperty(globalThis, "window")
  }
})
