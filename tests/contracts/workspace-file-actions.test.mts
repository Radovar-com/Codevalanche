import { selectionReplies } from "../../lib/generated/contracts/desktop-host/selection.ts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"
import { desktopWorkspaceActionContract } from "../../scripts/contracts/desktop-host-workspace.mjs"
import { readDesktopWorkspaceAction } from "../../lib/generated/contracts/desktop-host/index.ts"
import {
  openCodevalancheStudioPathInEditor, revealCodevalancheStudioFileFolder, revealCodevalancheStudioWorkspaceRoot,
} from "../../app/studio/_components/codevalancheStudioFileExternalActions.ts"

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const bridge = "desktop/src-tauri/src/desktop-host-bridge.js"
const editor = "open_workspace_in_editor"
const reveal = "reveal_workspace"
const path = "/fictional/example.txt"
const open = () => openCodevalancheStudioPathInEditor(path, "cursor")
const show = () => revealCodevalancheStudioFileFolder(path)

async function fixture(exercise: (answer: (value: unknown) => void, calls: unknown[]) => Promise<void>) {
  const calls: unknown[] = []
  let reply: unknown
  const window = { __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: async (name: string, args: unknown) => {
      calls.push([name, structuredClone(args)])
      if (reply instanceof Error) throw reply
      return reply
    },
  } }
  runInNewContext(read(bridge), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 32, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const original = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { value: window, configurable: true })
  try { await exercise(value => { reply = value }, calls) }
  finally {
    if (original) Object.defineProperty(globalThis, "window", original)
    else Reflect.deleteProperty(globalThis, "window")
  }
}

test("Studio file actions keep the exact argument order, success and native refusal codes", () => fixture(async (answer, calls) => {
  answer({ ok: true })
  assert.deepEqual(await open(), { status: "opened" })
  assert.deepEqual(await show(), { status: "opened" })
  assert.deepEqual(await revealCodevalancheStudioWorkspaceRoot("/fictional"), { status: "opened" })
  assert.deepEqual(calls, [[editor, { path, editor: "cursor" }], [reveal, { path }], [reveal, { path: "/fictional" }]])
  for (const error of ["unauthorized_sender", "workspace_editor_request_invalid", "workspace_editor_path_invalid",
    "workspace_editor_not_installed", "workspace_editor_open_failed"]) {
    answer({ ok: false, error })
    assert.deepEqual(await open(), { status: "refused", error })
  }
  for (const error of ["unauthorized_sender", "workspace_reveal_path_invalid", "workspace_reveal_request_invalid", "workspace_reveal_failed"]) {
    answer({ ok: false, error })
    assert.deepEqual(await show(), { status: "refused", error })
  }
}))

test("contradictory desktop replies never report files as opened", () => fixture(async (answer, calls) => {
  for (const value of [{ ok: true, error: "workspace_editor_not_installed" }, { ok: true, error: null },
    { ok: true, url: "unused" }, { ok: true, code: "failed" }, Object.create({ ok: true }), { ok: "true" },
    [], null, new Error("transport")]) {
    answer(value)
    assert.deepEqual(await open(), value instanceof Error ? { status: "unavailable" } : { status: "invalid", error: "workspace_editor_open_failed" })
    assert.deepEqual(await show(), value instanceof Error ? { status: "unavailable" } : { status: "invalid", error: "workspace_reveal_failed" })
  }
  assert.equal(calls.length, 18)
}))

test("wrong command codes and non-string errors stay outside the Studio result", () => fixture(async answer => {
  for (const value of [{ ok: false, error: { code: "other" } }, { ok: false, error: "unknown" },
    { error: "workspace_editor_not_installed" }, { ok: false, error: "workspace_editor_not_installed", url: "unused" }]) {
    answer(value)
    assert.deepEqual(await open(), { status: "invalid", error: "workspace_editor_open_failed" })
    assert.deepEqual(await show(), { status: "invalid", error: "workspace_reveal_failed" })
  }
  answer({ ok: false, error: "workspace_reveal_request_invalid" })
  assert.deepEqual(await open(), { status: "invalid", error: "workspace_editor_open_failed" })
  answer({ ok: false, error: "workspace_editor_not_installed" })
  assert.deepEqual(await show(), { status: "invalid", error: "workspace_reveal_failed" })
}))

test("workspace action readers inspect only own serializable values", () => {
  let touched = false
  const getter = { get ok() { touched = true; return true } }
  for (const command of [editor, reveal] as const) {
    assert.equal(readDesktopWorkspaceAction(command, getter), null)
    assert.equal(readDesktopWorkspaceAction(command, Object.create({ ok: true })), null)
    assert.equal(readDesktopWorkspaceAction(command, { ok: true, url: undefined }), null)
  }
  assert.equal(touched, false)
})

test("workspace action projection follows the Rust receipts and both Studio bindings", t => {
  const replies = [
    [editor, { ok: true, url: "unexpected" }], [editor, { ok: true, error: null }],
    [editor, { ok: false }], [reveal, { ok: false }],
    [reveal, { ok: true, url: "changed" }], [editor, { ok: false, error: "workspace_editor_missing" }],
    [reveal, { ok: false, error: null }], [reveal, { ok: false, error: "reveal_unknown" }],
    [editor, { ok: false, error: "unexpected" }],
  ] as const
  for (const [command, reply] of replies) assert.equal(selectionReplies[command](reply), false)
  const generate = (get: typeof read) => desktopWorkspaceActionContract(get, get(bridge)).join("\n")
  const expected = generate(read)
  assert.ok(read("lib/generated/contracts/desktop-host/index.ts").includes("\n" + expected + "\n"))
  const cases: [string, string, string, string][] = [
    [bridge, "openWorkspaceInEditor:", "{ path: workspacePath, editor }", "{ path: editor, editor: workspacePath }"],
    [bridge, "revealWorkspace:", "{ path: workspacePath }", "{ path: null }"],
  ]
  for (const [file, scope, before, after] of cases) {
    const source = read(file)
    const start = source.indexOf(scope)
    const at = source.indexOf(before, start)
    assert.ok(start >= 0 && at >= start, before)
    const altered = source.slice(0, at) + after + source.slice(at + before.length)
    const changed = () => generate(path => path === file ? altered : read(path))
    assert.throws(changed, /Desktop workspace:/u, before)
  }
  t.diagnostic("Workspace file actions: " + cases.length + " bindings and " + replies.length + " malformed replies")
})
