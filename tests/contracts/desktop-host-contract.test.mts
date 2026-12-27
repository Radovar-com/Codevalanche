import { selectionReplies } from "../../lib/generated/contracts/desktop-host/selection.ts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"
import { appearance } from "../../lib/generated/contracts/desktop-host/appearance.ts"
import { renderAppearance } from "../../scripts/contracts/desktop-host-appearance.mjs"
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

test("the inactive window material command still has the Rust request vocabulary", () => {
  const file = "desktop/src-tauri/src/commands/platform.rs"
  const producer = "desktop/src-tauri/src/commands/authorities/platform.rs"
  const bridge = "desktop/src-tauri/src/desktop-host-bridge.js"
  const baseline = generateDesktopHost()
  const declaration = 'window_material_set: { args: { request: { material: "opaque" | "translucent"; backgroundColor: string } }; result: WindowMaterialNativeFailure }'
  assert.ok(baseline.includes(declaration))
  const extra = change(file, '&["opaque", "translucent"]', '&["opaque", "translucent", "example"]')
  assert.ok(extra === baseline.replace(declaration, declaration.replace('"translucent"', '"translucent" | "example"')))
  for (const [source, before, after] of [
    [file, '&["material", "backgroundColor"]', '&["material", "background"]'],
    [file, "value.len() == 7", "value.len() == 8"],
    [bridge, "{ material, backgroundColor })", "{ material, background })"],
    [bridge, "windowMaterial: false,", "windowMaterial: true,"],
    [producer, '"windowMaterial.set" => "window_material_not_implemented"', '"windowMaterial.set" => "ok"'],
  ] as const) assert.throws(() => change(source, before, after), /Desktop platform/u)
})

test("window material refuses at native invoke and the disabled Studio setter exposes no receipt", async () => {
  const producer = "desktop/src-tauri/src/commands/authorities/platform.rs"
  const registration = "desktop/src-tauri/src/commands/authorities/mod.rs"
  const bridge = "desktop/src-tauri/src/desktop-host-bridge.js"
  const validator = "desktop/src-tauri/src/commands/platform.rs"
  const native = "desktop/src-tauri/src/host_bridge.rs"
  const baseline = generateDesktopHost()
  assert.ok(baseline.includes('type WindowMaterialNativeFailure = PlatformFailure | { "ok": false; "error": "window_material_not_implemented" }'))
  const fallback = 'other => json!({ "ok": false, "error": refusal_code(other) }),'
  assert.throws(() => change(producer, fallback, 'other => json!({ "ok": true }),'), /material fallback/u)
  assert.throws(() => change(producer, fallback, '"windowMaterial.set" => json!({ "ok": true }),\n            ' + fallback), /material fallback/u)
  assert.throws(() => change(registration, "platform_authority.invoke(path, request)", "platform_authority.invoke(path, other)"), /material transport/u)
  assert.throws(() => change(validator, "Ok(()) => response,", "Ok(()) => Value::Null,"), /material transport/u)
  assert.throws(() => change(bridge, "const answer = call('window_material_set'", "return call('window_material_set'"), /inactive material/u)
  assert.throws(() => change(native, 'window_material_set => ("windowMaterial.set"', 'window_material_set => ("windowMaterial.other"'), /Desktop path mismatch window_material_set/u)
  const calls: unknown[] = []
  let reject = false
  const window = {
    __TAURI_INTERNALS__: {
      transformCallback: () => 0,
      invoke: async (name: string, args: unknown) => {
        calls.push([name, structuredClone(args)])
        if (reject) throw new Error("transport")
        return { ok: false, error: "window_material_not_implemented" }
      },
    },
  }
  runInNewContext(read(bridge), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 32, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const api = Reflect.get(window, "codevalancheDesktop")
  assert.equal(api.capabilities.windowMaterial, false)
  const call = ["window_material_set", { request: { material: "opaque", backgroundColor: "#abc123" } }]
  for (reject of [false, true]) assert.equal(api.windowMaterial.set("opaque", "#abc123"), undefined)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [call, call])
})

test("the Studio permission set and the registered Rust commands pin the generated arguments", () => {
  const commands = generateDesktopHost()
  assert.equal(commands, read(output))
  const manifest = read("desktop/src-tauri/build.rs").split("AppManifest::new().commands(&[")[1]!.split("]")[0]!
  const registered = [...manifest.matchAll(/"(\w+)"/g)].map(match => match[1]!)
  const eligible = registered.filter(name => !/^(playlist_|updates_|account_auth_|computer_use_)/.test(name))
  const keys = [...commands.matchAll(/^  (\w+): \{ args:/gm)].map(match => match[1])
  assert.deepEqual(keys, eligible.sort())
  assert.match(commands, /open_workspace_in_editor: \{ args: \{ path: string; editor: string \}; result: SelectionReply<"open_workspace_in_editor"> \}/)
  assert.ok(commands.includes('open_external: { args: { targetUrl: string }; result: { "ok": true; "url": string } | { "ok": false; "error": string } }'))
  assert.match(commands, /pty_write: \{ args: \{ request: \{ readonly sessionId: string; readonly data: string \} \}; result:/)
  assert.match(commands, /host_load_snapshot: \{ args: \{ request: null \}/)
  assert.match(commands, /window_minimize: \{ args: undefined;/)
})

test("boot detail and receipts follow the Rust rules through the Studio adapter", async () => {
  const {
    readCodevalancheDesktopBootMilestoneBridge: readBridge,
    reportCodevalancheDesktopBootMilestone: report,
    resetCodevalancheDesktopBootMilestonesForTesting: reset,
  } = await import("../../lib/desktop/codevalancheDesktopBootMilestoneClient.ts")
  const { isCodevalancheDesktopBootMilestoneReportRequest: accepts } =
    await import("../../lib/desktop/codevalancheDesktopHostContract.ts")
  const calls: unknown[] = []
  let reply: unknown = { ok: true, recorded: true }
  const window = {
    __TAURI_INTERNALS__: {
      transformCallback: () => 0,
      invoke: async (name: string, args: unknown) => { calls.push([name, structuredClone(args)]); return reply },
    },
  }
  runInNewContext(read("desktop/src-tauri/src/desktop-host-bridge.js"), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 32, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const event = "studio.interactive"
  const extra = Object.fromEntries(Array.from({ length: 16 }, (_, index) =>
    ["field" + index, index ? index : "😀".repeat(512)]))
  assert.ok(accepts({ event, extra }))
  const bridge = readBridge(window)
  assert.ok(!("kind" in bridge))
  reset()
  try {
    assert.equal(report(event, { key: "😀".repeat(513) }, window), false)
    assert.equal(report(event, { ...extra, last: true }, window), false)
    assert.equal(report(event, { outcome: "replaced" }, window), false)
    assert.equal(report(event, { nested: Number.NaN }, window), false)
    assert.equal(report(event, { broken: "\ud800" }, window), false)
    assert.equal(report(event, { get bad(): never { throw new Error("property read") } }, window), false)
    assert.equal(accepts({ event, extra: { invalid: {} } }), false)
    const revoked = Proxy.revocable({}, {})
    revoked.revoke()
    assert.equal(accepts({ event, extra: revoked.proxy }), false)
    assert.equal(accepts({ event: event + " " }), false)
    assert.equal(accepts({ event, extra: null, additional: false }), false)
    assert.equal(calls.length, 0)
    assert.equal(report(event, extra, window), true)
    assert.equal(report(event, extra, window), false)
    assert.deepEqual(calls, [["boot_report_milestone", { event, extra }]])
    for (reply of [
      { ok: true, recorded: true }, { ok: true, recorded: false },
      ...["unauthorized_sender", "boot_milestone_unknown", "boot_milestone_detail_invalid"]
        .map(error => ({ ok: false, recorded: false, error })),
    ]) assert.deepEqual(await bridge.reportMilestone(event),
      reply && typeof reply === "object" && "ok" in reply && !reply.ok ? { ...reply, kind: "refused" } : reply)
    assert.deepEqual(calls[1], ["boot_report_milestone", { event, extra: null }])
    for (reply of [
      null, { ok: true }, { ok: true, recorded: true, error: "extra" },
      { ok: false, recorded: false, error: "unexpected" },
      { ok: false, recorded: true, error: "boot_milestone_unknown" },
      { ok: false, recorded: false, get error(): never { throw new Error("property read") } },
    ]) assert.deepEqual(await bridge.reportMilestone(event), { ok: false, kind: "invalid" })
    reset()
    const failed = { codevalancheDesktop: {
      capabilities: { bootMilestones: true }, boot: { reportMilestone() { throw new Error("transport") } },
    } }
    assert.equal(report(event, null, failed), true)
    assert.equal(report(event, null, failed), false)
    reset()
    assert.equal(report(event, null, {}), false)
  } finally { reset() }
})

test("boot command drift cannot silently change units, transport or receipt", () => {
  assert.throws(() => change(commandFile, "pub fn boot_report_milestone(", "pub fn boot_report_milestone_changed("),
    /Missing Rust signature boot_report_milestone/u)
  assert.throws(() => change("desktop/src-tauri/src/desktop-host-bridge.js",
    "invokeRaw('boot_report_milestone'", "invokeRaw('boot_report_milestone_changed'"), /Missing Studio call boot_report_milestone/u)
  const boot = appearance.boot_report_milestone
  assert.equal(boot.request.maxScalars, 512)
  assert.equal(boot.request.maxKeys, 16)
  assert.throws(() => change(commandFile, "    extra: Option<Value>,\n) -> BootMilestoneReportResult",
    "    extra: String,\n) -> BootMilestoneReportResult"), /Boot milestone arguments/u)
  assert.equal(boot.response.Accepted.recorded.type, "boolean")
  assert.throws(() => change("desktop/src-tauri/src/desktop-host-bridge.js", "invokeRaw('boot_report_milestone', { event, extra })",
    "invokeRaw('boot_report_milestone', { event })"), /Missing Studio call boot_report_milestone/u)
  assert.equal(boot.errors.invalid, "boot_milestone_detail_invalid")
})

test("tab openings keep the Rust pixel limits, identity and whole layout through the Studio adapter", async () => {
  const { createCodevalancheTabCutoutSender } =
    await import("../../lib/codevalanche/browser/codevalancheUserBrowserFloatingCover.ts")
  const { readDesktopTabCutouts: readLayout } = await import("../../lib/generated/contracts/desktop-host/index.ts")
  const calls: unknown[] = []
  let reply: unknown = { ok: true }
  const window = {
    __TAURI_INTERNALS__: {
      transformCallback: () => 0,
      invoke: async (name: string, args: unknown) => { calls.push([name, structuredClone(args)]); return reply },
    },
  }
  runInNewContext(read("desktop/src-tauri/src/desktop-host-bridge.js"), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 32, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const tabId = "A_-.:1" + "a".repeat(122)
  const rect = { x: 0, y: 32_768, width: 1, height: 32_768, radius: 64 }
  const cutouts = Array.from({ length: 16 }, () => ({ ...rect }))
  assert.ok(readLayout({ tabId, cutouts }))
  const sparse = [rect]
  sparse.length = 2
  for (const invalid of [
    { tabId: tabId + "a", cutouts }, { tabId: "", cutouts }, { tabId: "t\n", cutouts }, { tabId: "ț", cutouts },
    { tabId, cutouts, extra: true }, { tabId, cutouts: sparse }, { tabId, cutouts: [...cutouts, rect] },
    ...[{ width: 0 }, { height: 0 }, { x: -1 }, { y: 32_769 }, { radius: 65 }, { radius: 0.1 },
      { radius: Number.NaN }, { extra: true }].map(change => ({ tabId, cutouts: [{ ...rect, ...change }] })),
  ]) assert.equal(readLayout(invalid), null)
  let refused = 0
  const queue = createCodevalancheTabCutoutSender({
    tabId, bridge: Reflect.get(window, "codevalancheDesktop").userBrowser, onRefused: () => { refused++ },
  })
  const settle = () => new Promise<void>(resolve => setImmediate(resolve))
  queue.set([{ ...rect, get width(): never { throw new Error("property read") } }])
  queue.set([{ ...rect, x: -1 }])
  await settle()
  assert.equal(refused, 2)
  assert.equal(calls.length, 0)
  const snapshot = structuredClone(cutouts)
  queue.set(cutouts)
  cutouts[0]!.width = 2
  await settle()
  queue.set(snapshot)
  await settle()
  assert.deepEqual(calls, [["user_browser_set_tab_cutouts", { request: { tabId, cutouts: snapshot } }]])
  for (reply of [{ ok: true, extra: true }, { ok: 1 }, { ok: false, error: "user_browser_bounds_invalid" }, null]) {
    const prior = refused
    queue.set([rect])
    await settle()
    assert.equal(refused, prior + 1)
  }
  reply = { ok: true }
  queue.dispose()
  await settle()
  assert.deepEqual(calls.at(-1), ["user_browser_set_tab_cutouts", { request: { tabId, cutouts: [] } }])
})

test("tab opening routes, units and each Rust bound have independent witnesses", () => {
  const file = "desktop/src-tauri/src/commands/user_browser.rs"
  const baseline = generateDesktopHost()
  const row = baseline.split("\n").find(line => line.startsWith("  user_browser_set_tab_cutouts:")) ?? ""
  assert.match(row, /user_browser_set_tab_cutouts: \{ args: \{ request: \{ tabId: string; cutouts: readonly DesktopTabCutout\[\] \}/u)
  for (const [before, after, key, initial, changed] of [
    ["MAX_CUTOUTS: usize = 16", "MAX_CUTOUTS: usize = 17", "count", 16, 17],
    ["MAX_CUTOUT_RADIUS: i64 = 64", "MAX_CUTOUT_RADIUS: i64 = 65", "radius", 64, 65],
    ["MAX_TAB_ID: usize = 128", "MAX_TAB_ID: usize = 129", "tabIdBytes", 128, 129],
    ["MAX_BOUND: i64 = 32_768", "MAX_BOUND: i64 = 32_769", "bound", 32768, 32769],
  ] as const) {
    const prior = '"' + key + '":' + initial
    const next = '"' + key + '":' + changed
    const edited = change(file, before, after)
    assert.notEqual(edited, baseline)
    assert.ok(edited === baseline.replace(prior, next))
  }
  assert.throws(() => change(file, "cutouts.len() > MAX_CUTOUTS", "cutouts.len() >= MAX_CUTOUTS"), /cutout request/u)
  assert.throws(() => change(file, '"height", "radius"], &[], BOUNDS_INVALID', '"height", "corner"], &[], BOUNDS_INVALID'), /cutout fields/u)
  assert.throws(() => change("desktop/src-tauri/src/host_bridge.rs", 'user_browser_set_tab_cutouts => ("userBrowser.setTabCutouts"',
    'user_browser_set_tab_cutouts => ("userBrowser.changed"'), /cutout route/u)
  assert.throws(() => change("desktop/src-tauri/src/desktop-host-bridge.js", "call('user_browser_set_tab_cutouts'",
    "call('changed_cutouts'"), /cutout route/u)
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
    assert.deepEqual(await readCodevalancheStudioInstalledEditors(), { status: "ready", editors: ["vscode"] })
    reply = { ok: true }
    assert.deepEqual(await openCodevalancheStudioPathInEditor(path, "vscode"), { status: "opened" })
    assert.deepEqual(await revealCodevalancheStudioPath(path, path), { status: "opened" })
    assert.deepEqual(calls, [
      ["list_workspace_editors", undefined],
      ["open_workspace_in_editor", { path, editor: "vscode" }],
      ["reveal_workspace", { path }],
    ])
    for (reply of [{ ok: true }, { ok: true, editors: "vscode" }]) {
      assert.deepEqual(await readCodevalancheStudioInstalledEditors(), { status: "invalid" })
    }
    for (reply of [{}, { ok: "true" }]) {
      assert.equal((await openCodevalancheStudioPathInEditor(path, "vscode")).status, "invalid")
      assert.equal((await revealCodevalancheStudioPath(path, path)).status, "invalid")
    }
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original)
    else Reflect.deleteProperty(globalThis, "window")
  }
})

test("diagnostic save requires the native outcome, including a real cancellation flag", async () => {
  const { exportCodevalancheLogs } = await import("../../lib/desktop/exportLogs/codevalancheExportLogsClient.ts")
  const calls: unknown[] = []
  let reply: unknown
  const window = { __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: async (name: string, args: unknown) => { calls.push([name, structuredClone(args)]); return reply },
  } }
  runInNewContext(read("desktop/src-tauri/src/desktop-host-bridge.js"), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 32, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const api = Reflect.get(window, "codevalancheDesktop")
  const archive = new Uint8Array(32)
  archive.set([80, 75, 3, 4])
  let discards = 0
  const fetch = async (_url: string, init: RequestInit) => {
    const { action } = JSON.parse(String(init.body))
    if (action === "prepare") return Response.json({ ok: true, token: "a".repeat(48), preview: { files: [{ path: "versions.json" }] } })
    if (action === "discard") { discards++; return Response.json({ ok: true }) }
    assert.equal(action, "download")
    return new Response(archive, { headers: { "content-type": "application/zip" } })
  }
  const attempt = (title = "Export") => exportCodevalancheLogs(title, { fetch, save: api.windowControls.saveDiagnosticPack })
  for (const cancelled of [true, false]) {
    reply = { ok: true, cancelled, future: true }
    assert.deepEqual(await attempt(), { ok: true, cancelled })
    assert.deepEqual(calls.pop(), ["diagnostic_export_save", { zip: btoa(String.fromCharCode(...archive)), title: "Export" }])
  }
  assert.equal(discards, 0)
  for (reply of [{ ok: true }, { ok: true, cancelled: "false" }, { ok: true, cancelled: false, error: "diagnostic_save_failed" },
    { ok: "true", cancelled: false }, { ok: false, error: "future_reason" }, {}, [], null]) {
    const count = discards
    assert.deepEqual(await attempt(), { ok: false, stage: "save", code: null })
    assert.equal(discards, count + 1)
  }
  for (const error of ["diagnostic_save_failed", "diagnostic_zip_invalid", "unauthorized_sender"]) {
    reply = { ok: false, error }
    assert.deepEqual(await attempt(), { ok: false, stage: "save", code: error })
  }
  const { diagnosticSaveLimits } = await import("../../lib/generated/contracts/desktop-host/index.ts")
  reply = { ok: true, cancelled: false }
  const max = diagnosticSaveLimits.titleBytes
  const title = "😀".repeat(Math.floor(max / 4)) + "x".repeat(max % 4)
  assert.deepEqual(await attempt(title), { ok: true, cancelled: false })
  const sent = calls.length
  assert.deepEqual(await attempt(title + "x"), { ok: false, stage: "save", code: "diagnostic_zip_invalid" })
  assert.equal(calls.length, sent)
})

test("changing a diagnostic field, refusal, limit or adapter breaks DesktopHost parity", () => {
  const file = "desktop/src-tauri/src/commands/diagnostic_export.rs"
  const owner = "desktop/src-tauri/src/commands/diagnostic_export_file.rs"
  const bridge = "desktop/src-tauri/src/desktop-host-bridge.js"
  const baseline = generateDesktopHost()
  assert.match(baseline, /diagnostic_export_save: \{ args: \{ zip: string; title: string \}; result: DiagnosticSaveResult \}/u)
  for (const [source, before, after] of [
    [file, "zip: String", "archive: String"], [file, "title: String", "caption: String"],
    [file, "MAX_TITLE_BYTES: usize = 240", "MAX_TITLE_BYTES: usize = 241"],
    [owner, "MAX_ZIP_BYTES: usize = 2", "MAX_ZIP_BYTES: usize = 3"],
    [owner, "MIN_ZIP_BYTES: usize = 22", "MIN_ZIP_BYTES: usize = 23"],
    ...["diagnostic_save_failed", "diagnostic_zip_invalid", "unauthorized_sender"].map(code => [file, code, code + "_changed"]),
  ]) {
    assert.ok(read(source).includes(before), before)
    assert.notEqual(change(source, before, after), baseline, before)
  }
  assert.throws(() => change(bridge, "invokeRaw('diagnostic_export_save', { zip, title })", "invokeRaw('diagnostic_export_save', { title, archive: zip })"), /Diagnostic save adapter/u)
  assert.throws(() => change(file, "Result<DiagnosticSaveResult, ()>", "Result<Value, ()>"), /Diagnostic save result/u)
  assert.ok(baseline.includes('"cancelled": boolean'))
  assert.throws(() => change(file, "title.len() > MAX_TITLE_BYTES", "title.len() > 241"), /Diagnostic save limits/u)
})

test("each Studio caption button invokes its own command and checks the result", async () => {
  const { readCodevalancheWindowControlsModel } = await import("../../app/studio/_components/codevalancheWindowControlsModel.ts")
  const calls: unknown[] = []
  let reply: unknown
  const window = { __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: async (name: string, args: unknown) => { calls.push([name, structuredClone(args)]); return reply },
  } }
  runInNewContext(read("desktop/src-tauri/src/desktop-host-bridge.js"), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 36, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const model = readCodevalancheWindowControlsModel(window)
  assert.ok(model)
  assert.deepEqual(model.buttons.map(button => button.id), ["minimize", "toggleMaximize", "close"])
  const commands = { minimize: "window_minimize", toggleMaximize: "window_toggle_maximize", close: "window_close" }
  for (const button of model.buttons) {
    const toggle = button.id === "toggleMaximize"
    for (reply of [
      ...(toggle ? [{ ok: true, maximized: true }, { ok: true, maximized: false }] : [{ ok: true }]),
      { ok: false, error: "unauthorized_sender" }, { ok: false, error: "window_unavailable" },
      { ok: false, error: toggle ? "window_maximize_failed" : commands[button.id] + "_failed" },
    ]) {
      assert.deepEqual(await button.invoke(), reply)
      assert.deepEqual(calls.pop(), [commands[button.id], undefined])
    }
    for (reply of [null, [], {}, { ok: false }, { ok: true, error: "window_unavailable" },
      { ok: true, maximized: 1 }, { ok: false, error: "future_reason" }, { ok: "true" },
      toggle ? { ok: true } : { ok: true, maximized: true }]) {
      assert.equal(await button.invoke(), null)
      assert.deepEqual(calls.pop(), [commands[button.id], undefined])
    }
  }
  assert.deepEqual(calls, [])
})

test("caption signatures, fields and refusal codes cannot drift from the bridge", () => {
  const file = "desktop/src-tauri/src/window/controls.rs"
  const baseline = generateDesktopHost()
  for (const command of ["window_minimize", "window_toggle_maximize", "window_close"]) {
    assert.ok(baseline.includes(command + ': { args: undefined; result: { "ok": true'))
    const fn = "pub fn " + command + "(window: WebviewWindow) -> Value"
    assert.throws(() => change(file, fn, fn.replace("Value", "DiagnosticSaveResult")), /Caption result/u)
    assert.throws(() => change(file, fn, fn.replace("WebviewWindow", "WebviewWindow, id: String")), /Caption result/u)
  }
  assert.ok(baseline.includes('"ok": true; "maximized": boolean'))
  for (const code of ["window_unavailable", "window_minimize_failed", "window_maximize_failed", "window_close_failed"]) {
    assert.notEqual(change(file, 'Refused::new("' + code + '")', 'Refused::new("' + code + '_new")'), baseline)
  }
  assert.throws(() => change("desktop/src-tauri/src/desktop-host-bridge.js", "toggleMaximize: () => invokeRaw('window_toggle_maximize')",
    "wrong: () => invokeRaw('window_toggle_maximize')"), /Caption adapter/u)
})

test("host load supports one new lease, strict renewals and closed requests", async () => {
  const { isHostLoadRequest, invokeHostLoad, HOST_LOAD_LEASE_MS } = await import("../../lib/generated/contracts/desktop-host/index.ts")
  assert.equal(HOST_LOAD_LEASE_MS, 30_000)
  const id = "aB_4-".padEnd(64, "x")
  for (const value of [null, {}, { watcherId: null }]) {
    assert.equal(isHostLoadRequest("host_load_watch", value), true)
    assert.equal(isHostLoadRequest("host_load_unwatch", value), false)
  }
  for (const name of ["host_load_watch", "host_load_unwatch"] as const) {
    assert.equal(isHostLoadRequest(name, { watcherId: id }), true)
    for (const value of [[], "x", { other: id }, { watcherId: id, extra: true }, { watcherId: 1 },
      { watcherId: "" }, { watcherId: id + "x" }, { watcherId: "x\n" }, { watcherId: "é" }, { watcherId: "a b" }]) {
      assert.equal(isHostLoadRequest(name, value), false)
    }
  }
  assert.equal(isHostLoadRequest("host_load_snapshot", null), true)
  assert.equal(isHostLoadRequest("host_load_snapshot", {}), false)
  let reply: unknown
  const calls: unknown[] = []
  const window = { __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: async (name: string, args: unknown) => { calls.push([name, structuredClone(args)]); return reply },
  } }
  runInNewContext(read("desktop/src-tauri/src/desktop-host-bridge.js"), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 36, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const { readCodevalancheHostLoadBridge } = await import("../../lib/desktop/codevalancheHostLoad.ts")
  const bridge = readCodevalancheHostLoadBridge(window)
  assert.ok(bridge)
  assert.equal(await invokeHostLoad(bridge, "host_load_watch", { watcherId: "" }), null)
  assert.equal(await invokeHostLoad(bridge, "host_load_unwatch", { watcherId: "x " }), null)
  assert.deepEqual(calls, [])
  reply = { ok: true, snapshot: null }
  assert.deepEqual(await invokeHostLoad(bridge, "host_load_snapshot", null), reply)
  assert.deepEqual(calls.pop(), ["host_load_snapshot", { request: null }])
  reply = { ok: true, watcherId: id, snapshot: null }
  assert.deepEqual(await invokeHostLoad(bridge, "host_load_watch", null), reply)
  assert.deepEqual(calls.pop(), ["host_load_watch", { request: null }])
  assert.deepEqual(await invokeHostLoad(bridge, "host_load_watch", { watcherId: id }), reply)
  assert.deepEqual(calls.pop(), ["host_load_watch", { request: { watcherId: id } }])
  reply = { ok: true }
  assert.deepEqual(await invokeHostLoad(bridge, "host_load_unwatch", { watcherId: id }), reply)
  assert.deepEqual(calls.pop(), ["host_load_unwatch", { request: { watcherId: id } }])
  reply = { ok: true, snapshot: { v: 1 }, watcherId: id }
  assert.equal(await invokeHostLoad(bridge, "host_load_watch", null), null)
  assert.deepEqual(calls.splice(0), [
    ["host_load_watch", { request: null }],
    ["host_load_unwatch", { request: { watcherId: id } }],
  ])
  for (const error of ["host_load_request_invalid", "unauthorized_sender"]) {
    reply = { ok: false, error }
    assert.deepEqual(await invokeHostLoad(bridge, "host_load_watch", null), reply)
  }
  for (reply of [null, [], { ok: false, error: "future" }, { ok: true }, { ok: true, watcherId: id },
    { ok: true, watcherId: id, snapshot: { v: 1 } }, { ok: true, watcherId: id, snapshot: null, error: "refused" },
    { ok: true, watcherId: " ", snapshot: null }, { ok: true, watcherId: "wrong", snapshot: null }]) {
    assert.equal(await invokeHostLoad(bridge, "host_load_watch", { watcherId: id }), null)
  }
})

test("a bad lease is never renewed and a mismatched reply cannot redirect cleanup", async () => {
  const { watchCodevalancheHostLoad } = await import("../../lib/desktop/codevalancheHostLoad.ts")
  const ids = ["bad id", "valid", "other"]
  const calls: string[] = []
  let tick = () => {}
  const stop = watchCodevalancheHostLoad({
    onSnapshot: () => () => {},
    snapshot: async () => null,
    watch: async id => { calls.push("watch:" + (id ?? "new")); return { ok: true, watcherId: ids.shift(), snapshot: null } },
    unwatch: async id => { calls.push("unwatch:" + id); return { ok: true } },
  }, () => assert.fail("no sample"), { schedule: run => { tick = run; return () => {} } })
  for (let i = 0; i < 3; i++) {
    await new Promise(resolve => setImmediate(resolve))
    if (i < 2) tick()
  }
  stop()
  assert.deepEqual(calls, ["watch:new", "watch:new", "watch:valid", "unwatch:valid"])
})

test("host load source changes alter the output or stop the generator", () => {
  const rust = "desktop/src-tauri/src/commands/host_load.rs"
  const snapshot = "desktop/native/rust/codevalanche-host-load/src/snapshot.rs"
  const service = "desktop/src-tauri/src/host_load.rs"
  const bridge = "desktop/src-tauri/src/desktop-host-bridge.js"
  const baseline = generateDesktopHost()
  for (const method of ["watch", "unwatch", "snapshot"]) {
    const row = baseline.split("\n").find(line => line.startsWith("  host_load_" + method + ": { args:"))
    assert.ok(row && !row.includes("unknown"), method)
    const handler = 'Ok(answer("' + method + '", &request))'
    assert.throws(() => change(rust, handler, 'Ok(answer("wrong", &request))'), /Host load/u)
  }
  for (const [file, before, after] of [
    [rust, "MAX_WATCHER_ID: usize = 64", "MAX_WATCHER_ID: usize = 65"],
    [rust, '"host_load_request_invalid"', '"invalid_other"'],
    [rust, '"unauthorized_sender"', '"unauthorized_other"'],
    [service, "STUDIO_LEASE: Duration = Duration::from_secs(30)", "STUDIO_LEASE: Duration = Duration::from_secs(45)"],
    [snapshot, "HEAVIEST_MAX: usize = 3", "HEAVIEST_MAX: usize = 4"],
  ]) assert.notEqual(change(file, before, after), baseline)
  for (const [file, before, after] of [
    [rust, '&[], &["watcherId"]', '&[], &["other"]'],
    [rust, '&["watcherId"], &[]', '&[], &["watcherId"]'],
    [snapshot.replace("snapshot.rs", "sampler.rs"), "pub fn latest(&self) -> Option<HostLoadSnapshot>", "pub fn latest(&self) -> HostLoadSnapshot"],
    [snapshot.replace("snapshot.rs", "model.rs"), "v: HOST_LOAD_SNAPSHOT_VERSION,", "v: 2,"],
    [snapshot.replace("snapshot.rs", "attribution.rs"), "runs.truncate(HEAVIEST_MAX)", "runs.truncate(4)"],
    [service, 'HOST_LOAD_EVENT: &str = "codevalanche-desktop:host-load"', 'HOST_LOAD_EVENT: &str = "renamed"'],
    [snapshot, "pub commit_percent: Option<f64>,", "pub commit_percent: Money,"],
    [rust, "id.len() <= MAX_WATCHER_ID", "id.len() < MAX_WATCHER_ID"],
    [rust, "b'_' | b'-'", "b'_' | b'.'"],
    [rust, 'watcher_id: id, snapshot: service.latest()', 'watcher_id: id, sample: service.latest()'],
    [bridge, "watcherId ? { watcherId } : null", "watcherId ? { id: watcherId } : null"],
    [bridge, "call('host_load_unwatch', { watcherId })", "call('host_load_unwatch', { id: watcherId })"],
    [snapshot, "HOST_LOAD_SNAPSHOT_VERSION: u32 = 1", "HOST_LOAD_SNAPSHOT_VERSION: u32 = 2"],
    [snapshot, 'rename_all = "camelCase"', 'rename_all = "snake_case"'],
  ]) assert.throws(() => change(file, before, after), /Host load/u)
  const body = read(snapshot).split("#[cfg(test)]")[0]!
  const declarations = [...body.matchAll(/^    pub \w+: [\w<>]+,|^    [A-Z]\w+,/gmu)]
  assert.ok(declarations.length >= 30)
  for (const match of declarations) {
    const before = body.slice(0, match.index + match[0].length)
    const renamed = before.replace(/(\w+)(: [\w<>]+)?,$/u, "$1Changed$2,")
    if (/pub (v|heaviest):/u.test(match[0])) assert.throws(() => change(snapshot, before, renamed), /Host load/u)
    else assert.notEqual(change(snapshot, before, renamed), baseline, match[0])
  }
})

test("both first-paint caption refusals and the Studio bridge share the generated code", () => {
  const file = "desktop/src-tauri/src/window/skeleton_controls.rs"
  const bridge = "desktop/src-tauri/src/host_bridge.rs"
  const shared = "crate::host_bridge::UNAUTHORIZED"
  assert.ok(/pub\(crate\) const UNAUTHORIZED: &str = "unauthorized_sender";/u.test(read(bridge)))
  assert.throws(() => change(bridge, "pub(crate) const UNAUTHORIZED", "const UNAUTHORIZED"), /Caption refusal/u)
  for (const expression of ["map_err(|_| " + shared + ")", "ok_or(" + shared + ")"]) {
    assert.throws(() => change(file, expression, expression.replace(shared, '"unauthorized_sender"')), /Caption refusal/u)
  }
  assert.throws(() => change(file, "authorize_studio_caller(window, &state)", "authorize_other(window, &state)"), /Caption refusal/u)
  assert.throws(() => change(bridge, "window.url().map_err(|_| UNAUTHORIZED)", 'window.url().map_err(|_| "stale")'), /Caption refusal/u)
  const generated = change(bridge, 'const UNAUTHORIZED: &str = "unauthorized_sender"', 'const UNAUTHORIZED: &str = "fixture_refusal"')
  assert.equal(generated.split("const captionActions = ")[1]!.split("type CaptionMethod")[0]!.match(/"fixture_refusal"/gu)?.length, 3)
})

test("app icon reads and changes preserve native failures, applied surfaces and the requested id", async () => {
  const { readCodevalancheDesktopAppIconFromGlobal: get, setCodevalancheDesktopAppIconFromGlobal: set } =
    await import("../../lib/desktop/codevalancheDesktopAppIconClient.ts")
  const calls: unknown[] = []
  let reply: unknown
  const window = { __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: async (name: string, args: unknown) => { calls.push([name, structuredClone(args)]); return reply },
  } }
  runInNewContext(read("desktop/src-tauri/src/desktop-host-bridge.js"), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 36, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const scope = { codevalancheDesktop: Reflect.get(window, "codevalancheDesktop") }
  reply = { iconId: "blue" }
  assert.deepEqual(await get(scope), { ok: true, iconId: "blue", applied: [], skipped: [], persisted: null, error: null })
  assert.deepEqual(calls.pop(), ["app_icon_get", { request: null }])
  for (const error of ["unauthorized_sender", "host_authority_unavailable", "platform_request_invalid", "platform_result_invalid"]) {
    reply = { ok: false, error }
    for (const result of [await get(scope), await set("light", scope)]) {
      assert.equal(result.ok, false)
      assert.equal(result.error, error)
    }
  }
  for (reply of [null, [], {}, { iconId: "future" }, { iconId: "light", path: "hidden" }, { ok: false, iconId: "blue" }]) {
    assert.equal((await get(scope)).ok, false)
  }
  const success = { ok: true, iconId: "light", persisted: true, applied: ["window", "taskbar"], skipped: ["shortcut"] }
  reply = success
  assert.deepEqual(await set("light", scope), { ...success, error: null })
  assert.deepEqual(calls.pop(), ["app_icon_set", { request: { iconId: "light" } }])
  for (reply of [{ ...success, persisted: false }, { ...success, iconId: "default" }, { ...success, iconPath: "hidden" },
    { ...success, applied: ["unexpected"] }, { ...success, applied: Array(9).fill("window") },
    { ok: true, iconId: "light" }, { ...success, applied: Array(1) }]) {
    assert.equal((await set("light", scope)).ok, false)
  }
  for (const error of ["app_icon_persistence_failed", "app_icon_apply_failed"]) {
    reply = { ...success, ok: false, error, persisted: false,
      ...(error === "app_icon_apply_failed" ? { rollback: { persisted: true, applied: false } } : {}) }
    assert.deepEqual(await set("light", scope), { ok: false, kind: "refused", iconId: "light", applied: [], skipped: ["shortcut"], persisted: false, error })
  }
  const { desktopAppIconIds } = await import("../../lib/desktop/codevalancheDesktopAppearanceContract.ts")
  const { listCodevalancheAppIconOptions } = await import("../../lib/ui/codevalanche-app-icon.ts")
  assert.deepEqual(desktopAppIconIds, listCodevalancheAppIconOptions().map(entry => entry.id))
  const { readCodevalancheDesktopAppIconSurfaces } = await import("../../lib/desktop/codevalancheDesktopAppIconClient.ts")
  assert.deepEqual(readCodevalancheDesktopAppIconSurfaces({ applied: ["dock", "other", "dock"] }, "applied"), ["dock"])
  const sent = calls.length
  assert.equal((await Reflect.apply(set, null, ["unknown", scope])).ok, false)
  assert.equal(calls.length, sent)
})

test("build info is complete and bounded in UTF-16 units before the titlebar reads it", async () => {
  const { getCodevalancheDesktopBuildInfoFromGlobal: get } = await import("../../lib/desktop/codevalancheDesktopBuildInfoClient.ts")
  const readInfo = (value: unknown) => get({ codevalancheDesktop: { getBuildInfo: async () => value } })
  const info = { appName: "Studio", version: "1.2.3", commit: "a".repeat(128), channel: "😀".repeat(32), generatedAt: "", buildLabel: "" }
  assert.deepEqual(await readInfo(info), info)
  for (const invalid of [{ version: "1" }, { ...info, commit: info.commit + "a" }, { ...info, channel: info.channel + "!" },
    { ...info, version: "" }, { ...info, generatedAt: null }, { ...info, appName: "" }, { ...info, ok: false }, { ok: false, error: "build_info_unavailable" }]) {
    assert.deepEqual(await readInfo(invalid), "error" in invalid
      ? { ...invalid, kind: "unavailable" } : { ok: false, kind: "invalid" })
  }
})

test("native platform fields, ids, outcomes, adapters and UTF-16 limits are bound to DesktopHost", () => {
  const bridge = "desktop/src-tauri/src/desktop-host-bridge.js"
  const baseline = generateDesktopHost()
  for (const command of ["app_icon_get", "app_icon_set", "get_build_info"]) {
    const row = baseline.split("\n").find(line => line.startsWith("  " + command + ": { args:"))
    assert.ok(row && !row.includes("unknown"), command)
  }
  const changeReply = appearance.app_icon_set.response
  assert.equal(changeReply.Saved.applied.maxItems, 8)
  assert.equal(changeReply.NotApplied.rollback.fields.applied.type, "boolean")
  assert.equal(changeReply.NotApplied.persisted.const, false)
  assert.equal(appearance.app_icon_get.response.Selected.iconId.type, "string")
  assert.equal(appearance.get_build_info.response.Unavailable.error.const, "build_info_unavailable")
  assert.equal(appearance.buildSourceMaxBytes, 64 * 1024)
  assert.deepEqual(changeReply.Saved.applied.items, ["window", "taskbar", "shortcut", "dock"])
  assert.deepEqual(appearance.app_icon_set.request.iconId, ["default", "light", "blue", "midnight"])
  const limits = Object.entries(appearance.get_build_info.response.Info).map(([field, spec]) => [field, spec.maxUtf16])
  assert.deepEqual(Object.fromEntries(limits), { appName: 512, version: 256, commit: 128, buildLabel: 256, channel: 64, generatedAt: 64 })
  for (const [source, before, after] of [
    [bridge, "call('app_icon_set', { iconId })", "call('app_icon_set', { id: iconId })"],
    [bridge, "getBuildInfo: () => noArgs('get_build_info')", "other: () => noArgs('get_build_info')"],
  ]) assert.throws(() => change(source, before, after), /Desktop platform/u)
})

test("every compiled appearance field, literal and bound participates in the generated snapshot", () => {
  const snapshot = read("lib/generated/contracts/desktop-host/appearance.ts")
  const render = (value: unknown) => renderAppearance("CV_APPEARANCE " + JSON.stringify(value))
  assert.equal(render(appearance), snapshot)
  assert.throws(() => renderAppearance(""), /one compiled/u)
  const line = "CV_APPEARANCE " + JSON.stringify(appearance)
  assert.throws(() => renderAppearance(line + "\n" + line), /one compiled/u)
  function visit(value: unknown, path: string[]) {
    if (value !== null && typeof value === "object") {
      for (const [key, nested] of Object.entries(value)) visit(nested, [...path, key])
      return
    }
    const copy = structuredClone(appearance)
    const parent = path.slice(0, -1).reduce<object>((obj, key) => Reflect.get(obj, key), copy)
    const key = path.at(-1)!
    const replacement = typeof value === "boolean" ? !value : typeof value === "number" ? value + 1 : String(value) + "_changed"
    assert.ok(Reflect.set(parent, key, replacement))
    try {
      assert.notEqual(render(copy), snapshot, path.join("."))
    } catch (error) {
      if (!(error instanceof Error && /^(Invalid |Desktop appearance policy)/u.test(error.message))) throw error
    }
  }
  visit(appearance, [])
})

test("nine RemotePcs calls validate native ids and lengths before dispatch", async () => {
  const { createCodevalancheRemotePcsClient } = await import("../../lib/desktop/codevalancheRemotePcs.ts")
  const calls: unknown[] = []
  const window = { __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: async (name: string, args: unknown) => {
      calls.push([name, structuredClone(args)])
      return { ok: false, error: "feature_disabled" }
    },
  } }
  runInNewContext(read("desktop/src-tauri/src/desktop-host-bridge.js"), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 36, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const client = createCodevalancheRemotePcsClient(Reflect.get(window, "codevalancheDesktop").remotePcs)
  assert.ok(client)
  const pcId = "0123456789abcdef"
  const commandId = "test_7-a"
  const name = "😀".repeat(32)
  const conversationId = "😀".repeat(256)
  const text = "😀".repeat(100_000)
  const modelId = "x".repeat(256)
  const projectRoot = "😀".repeat(4096)
  const cases = [
    ["check", { pcId }], ["forget", { pcId }], ["readConversations", { pcId }], ["pendingCommands", { pcId }],
    ["rename", { pcId, name }], ["resend", { pcId, commandId }], ["discard", { pcId, commandId }],
    ["send", { pcId, conversationId, text }], ["startRun", { target: "auto", projectRoot, modelId, text }],
  ] as const
  for (const [method, request] of cases) {
    const command = "remote_pcs_" + method.replace(/[A-Z]/gu, letter => "_" + letter.toLowerCase())
    assert.deepEqual(await Reflect.apply(client[method], client, Object.values(request)), { ok: false, error: "feature_disabled" })
    assert.deepEqual(calls.pop(), [command, { request }])
    const invalid: unknown[] = Object.values(request)
    invalid[0] = pcId.toUpperCase()
    assert.deepEqual(await Reflect.apply(client[method], client, invalid), { ok: false, error: "remote_pcs_result_invalid" })
    assert.equal(calls.length, 0, method)
  }
  for (const invalid of [" x", "x\u0085", "\n", name + "a", "x\u202e", "\u2068x", "\ud800"]) await client.rename(pcId, invalid)
  for (const invalid of [commandId.slice(1), commandId + ":", "q".repeat(129)]) {
    await client.discard(pcId, invalid)
    await client.resend(pcId, invalid)
  }
  for (const invalid of ["\u0085", "\u3000", "\ud800", text + "x"]) {
    await client.send(pcId, "c1", invalid)
    await client.startRun("auto", "local", "m", invalid)
  }
  await client.send(pcId, conversationId + "!", "ok")
  await client.startRun(pcId, projectRoot + "!", "m", "ok")
  await client.startRun("auto", "local", modelId + "!", "ok")
  assert.equal(calls.length, 0)
  await client.startRun(pcId, "local", "m", "ok")
  await client.resend(pcId, "z".repeat(128))
  assert.equal(calls.length, 2)
})

test("RemotePcs request signatures track real Rust branches, limits and argument order", () => {
  const source = "desktop/src-tauri/src/commands/remote_pcs.rs"
  const bridge = "desktop/src-tauri/src/desktop-host-bridge.js"
  const shim = "desktop/src-tauri/src/host_bridge.rs"
  const baseline = generateDesktopHost()
  for (const method of ["check", "forget", "readConversations", "pendingCommands", "rename", "resend", "discard", "send", "startRun"]) {
    const command = "remote_pcs_" + method.replace(/[A-Z]/gu, letter => "_" + letter.toLowerCase())
    const row = baseline.split("\n").find(line => line.startsWith("  " + command + ": { args:"))
    assert.ok(row && !row.includes("unknown"), method)
    const group = command + ' => ("remotePcs.' + method + '", HostGroup::RemotePcs)'
    assert.throws(() => change(shim, group, group.replace("HostGroup::RemotePcs", "HostGroup::Other")), /Desktop RemotePcs/u)
    const call = "call('" + command + "', { "
    assert.throws(() => change(bridge, call, call + "extra, "), /Desktop RemotePcs/u)
  }
  for (const [before, after] of [
    ["value.len() == 16", "value.len() == 17"],
    ["(8..=128).contains(&value.len())", "(9..=128).contains(&value.len())"],
    ["(8..=128).contains(&value.len())", "(8..=129).contains(&value.len())"],
    ["value.encode_utf16().count() <= 64", "value.encode_utf16().count() <= 65"],
    ["MESSAGE_MAX_CHARS: usize = 100_000", "MESSAGE_MAX_CHARS: usize = 100_001"],
    ["PROJECT_ROOT_MAX_CHARS: usize = 4_096", "PROJECT_ROOT_MAX_CHARS: usize = 4_097"],
    ["model.chars().count() <= 256", "model.chars().count() <= 257"],
    ["id.chars().count() <= 256", "id.chars().count() <= 257"],
  ]) assert.notEqual(change(source, before, after), baseline, before)
  for (const [before, after] of [
    ['&["pcId"], optional, REQUEST_INVALID', '&["id"], optional, REQUEST_INVALID'],
    ['&["pcId", "name"], &[], REQUEST_INVALID', '&["name", "pcId"], &[], REQUEST_INVALID'],
    ['&["pcId", "commandId"], &[], REQUEST_INVALID', '&["pcId", "id"], &[], REQUEST_INVALID'],
    ['&["pcId", "conversationId", "text"], &[], REQUEST_INVALID', '&["pcId", "body"], &[], REQUEST_INVALID'],
    ['&["target", "projectRoot", "modelId", "text"]', '&["target", "root", "modelId", "text"]'],
    ["id.chars().count() <= 256", "id.len() <= 256"],
    ["value.encode_utf16().count() <= 64", "value.len() <= 64"],
    ["!text.trim().is_empty()", "!text.is_empty()"],
    ['target != "auto"', 'target != "local"'],
    ["b'a'..=b'f'", "b'a'..=b'z'"],
    ["byte == b'_' || byte == b'-'", "byte == b'.' || byte == b'-'"],
  ]) assert.throws(() => change(source, before, after), /Desktop RemotePcs/u)
})

test("the native close must be confirmed before a pending quit can continue", async () => {
  const { readCodevalancheDesktopCloseGate, createCodevalancheStudioQuitGate } =
    await import("../../app/studio/_components/codevalancheStudioQuitGateModel.ts")
  const calls: unknown[] = []
  let reply: unknown
  const window = { __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: async (name: string, args: unknown) => { calls.push([name, structuredClone(args)]); return reply },
  } }
  runInNewContext(read("desktop/src-tauri/src/desktop-host-bridge.js"), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 36, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const send = readCodevalancheDesktopCloseGate({ codevalancheDesktop: Reflect.get(window, "codevalancheDesktop") })
  assert.ok(send)
  reply = { ok: true, error: "window_close_hide_failed" }
  createCodevalancheStudioQuitGate({ send, confirm: async () => "confirmed" }).onCloseRequested()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls.splice(0), ["asking", "accepted", "stay"].map(signal => ["window_close_gate", { signal }]))
  for (const signal of ["listening", "not-listening", "asking", "showing", "accepted", "quit", "stay"] as const) {
    reply = { ok: true }
    assert.deepEqual(await send(signal), reply)
    assert.deepEqual(calls.pop(), ["window_close_gate", { signal }])
  }
  for (const error of ["close_gate_signal_unknown", "close_gate_request_not_pending", "window_close_hide_failed", "unauthorized_sender"]) {
    reply = { ok: false, error }
    assert.deepEqual(await send("accepted"), reply)
    calls.pop()
  }
  for (reply of [null, [], { ok: false }, { ok: 1 }, { ok: false, error: "future" }, { ok: true, extra: true }]) {
    assert.equal(await send("accepted"), null)
    calls.pop()
  }
  assert.equal(await Reflect.apply(send, null, ["future"]), null)
  assert.deepEqual(calls, [])
})

test("only keyboard rows routed by the native menu template cross the bridge", async () => {
  const { invokeMenuShellAction } = await import("../../lib/generated/contracts/desktop-host/index.ts")
  const calls: unknown[] = []
  let reply: unknown
  const window = { __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: async (name: string, args: unknown) => { calls.push([name, structuredClone(args)]); return reply },
  } }
  runInNewContext(read("desktop/src-tauri/src/desktop-host-bridge.js"), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 36, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const { zoomCodevalancheWindowByWheel } = await import("../../app/studio/_components/useCodevalancheDesktopMenuKeyboard.ts")
  const saved = Object.getOwnPropertyDescriptor(globalThis, "window")
  reply = { ok: true }
  try {
    Object.defineProperty(globalThis, "window", { value: window, configurable: true })
    zoomCodevalancheWindowByWheel(120)
    zoomCodevalancheWindowByWheel(-120)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls.splice(0), [
      ["menu_run_shell_action", { menuId: "menu-zoom-in" }],
      ["menu_run_shell_action", { menuId: "menu-zoom-out" }],
    ])
  } finally {
    if (saved) Object.defineProperty(globalThis, "window", saved)
    else Reflect.deleteProperty(globalThis, "window")
  }
  const door = Reflect.get(window, "codevalancheDesktop").windowControls.runMenuShellAction
  for (const id of ["menu-new-window", "menu-zoom-in", "menu-zoom-out", "menu-actual-size", "menu-full-screen", "menu-devtools"]) {
    for (reply of [{ ok: true }, { ok: false, error: "unauthorized_sender" }, { ok: false, error: "menu_action_not_available" }]) {
      assert.deepEqual(await invokeMenuShellAction(id, door), reply)
      assert.deepEqual(calls.pop(), ["menu_run_shell_action", { menuId: id }])
    }
  }
  for (const id of ["menu-exit", "menu-new-chat", "menu-zoom-IN", "", "x".repeat(65)]) {
    assert.equal(await invokeMenuShellAction(id, door), null)
  }
  assert.deepEqual(calls, [])
  reply = { ok: true, error: "menu_action_not_available" }
  assert.equal(await invokeMenuShellAction("menu-zoom-in", door), null)
})

test("native close signals and native shell menu actions cannot drift silently", () => {
  const root = "desktop/src-tauri/src/"
  const gate = root + "window/close_gate.rs", menu = root + "commands/menu_shell.rs"
  const template = root + "menu/mod.rs", bridge = root + "desktop-host-bridge.js"
  const baseline = generateDesktopHost()
  for (const command of ["menu_run_shell_action", "window_close_gate"]) {
    const row = baseline.split("\n").find(line => line.startsWith("  " + command + ": { args:"))
    assert.ok(row && !row.includes("unknown"), command)
  }
  for (const [, word, name] of read(gate).matchAll(/"([a-z-]+)" => Some\(Self::(\w+)\),/gu)) {
    assert.throws(() => change(gate, '"' + word + '" => Some(Self::' + name + "),", ""), /Desktop window/u)
    assert.throws(() => change(gate, 'Self::' + name + ' => "' + word + '",', ""), /Desktop window/u)
  }
  for (const id of ["menu-new-window", "menu-zoom-in", "menu-zoom-out", "menu-actual-size", "menu-full-screen", "menu-devtools"]) {
    assert.notEqual(change(template, 'Some("' + id + '")', "None"), baseline)
  }
  for (const [file, before, after] of [
    [gate, "ACK_DEADLINE: Duration = Duration::from_secs(3)", "ACK_DEADLINE: Duration = Duration::from_secs(2)"],
    [menu, "MAX_MENU_ID_LEN: usize = 64", "MAX_MENU_ID_LEN: usize = 65"],
    [menu, '"menu_action_not_available"', '"not_available"'],
    ...["close_gate_signal_unknown", "close_gate_request_not_pending", "window_close_hide_failed"].map(code => [gate, '"' + code + '"', '"other"']),
  ]) assert.notEqual(change(file, before, after), baseline, before)
  for (const [file, before, after] of [
    [gate, "signal: String,", "other: String,"],
    [menu, "menu_id: String,", "other: String,"],
    [gate, "CloseGate::send(Ack { ok: Flag })", "CloseGate::send(Refused::new(error))"],
    [menu, "ShellMenu::send(Ack { ok: Flag })", "ShellMenu::send(Ack { accepted: Flag })"],
    [menu, "item.row_id.is_some()", "item.row_id.is_none()"],
    [bridge, "closeGate: (signal)", "wrong: (signal)"],
    [bridge, "runMenuShellAction: (menuId)", "wrong: (menuId)"],
  ]) assert.throws(() => change(file, before, after), /Desktop window/u)
})

test("Studio terminal controls accept only correlated native replies on a simulated bridge", async () => {
  const { resolveCodevalancheDesktopPtyBridge } = await import("../../lib/desktop/codevalancheDesktopPtyClient.ts")
  const calls: unknown[] = []
  let reply: unknown
  const window = { __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: async (name: string, args: unknown) => { calls.push([name, structuredClone(args)]); return reply },
  } }
  runInNewContext(read("desktop/src-tauri/src/desktop-host-bridge.js"), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 36, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const saved = Object.getOwnPropertyDescriptor(globalThis, "codevalancheDesktop")
  const readControls = () => {
    try {
      Object.defineProperty(globalThis, "codevalancheDesktop", { value: Reflect.get(window, "codevalancheDesktop"), configurable: true })
      const bridge = resolveCodevalancheDesktopPtyBridge()
      assert.equal(resolveCodevalancheDesktopPtyBridge(), bridge)
      return bridge
    } finally {
      if (saved) Object.defineProperty(globalThis, "codevalancheDesktop", saved)
      else Reflect.deleteProperty(globalThis, "codevalancheDesktop")
    }
  }
  const api = readControls()
  assert.ok(api)
  const sessionId = "fixture_1"
  const input = "😀".repeat(32_768)
  const invalid = { ok: false, error: "codevalanche_pty_response_invalid", message: null }
  reply = { ok: true }
  assert.deepEqual(await api.write(sessionId, input), reply)
  assert.deepEqual(calls.pop(), ["pty_write", { request: { sessionId, data: input } }])
  assert.deepEqual(await api.interrupt(sessionId), invalid)
  assert.deepEqual(calls.pop(), ["pty_interrupt", { request: { sessionId } }])
  // An interrupt names the frame Rust chose; a write has nothing to name.
  for (const ok of [true, false]) for (const escalated of [false, true]) {
    reply = { ok, escalated }
    assert.deepEqual(await api.interrupt(sessionId), reply)
    assert.deepEqual(await api.write(sessionId, "x"), invalid)
  }
  for (reply of [null, { ok: false }, { ok: true, escalated: 0 }, { ok: false, escalated: true, data: "extra" }]) {
    assert.deepEqual(await api.interrupt(sessionId), invalid)
  }
  reply = { ok: true, cols: 2, rows: 1 }
  assert.deepEqual(await api.resize(sessionId, 0, 0), reply)
  assert.deepEqual(calls.pop(), ["pty_resize", { request: { sessionId, cols: 0, rows: 0 } }])
  assert.deepEqual(await api.resize(sessionId, 80, 24), invalid)
  assert.deepEqual(await api.write(sessionId, "sample"), invalid)
  for (reply of [
    { ok: true, sessionId, cancelledBeforeSpawn: false, closed: true, pid: 0 },
    { ok: true, sessionId, cancelledBeforeSpawn: true, closed: false, reason: "unknown_session" },
    { ok: false, error: "codevalanche_pty_start_failed", message: null },
    { ok: false, error: "unauthorized_sender" }, { ok: false, error: "host_authority_unavailable" },
  ]) assert.deepEqual(await api.close(sessionId), reply)
  for (reply of [
    null, { ok: true }, { ok: false, error: "unknown" },
    { ok: true, sessionId: "other", cancelledBeforeSpawn: false, closed: true, pid: 0 },
    { ok: true, sessionId, cancelledBeforeSpawn: false, closed: true, pid: -1 },
    { ok: true, sessionId, cancelledBeforeSpawn: true, closed: false, reason: "unexpected" },
  ]) assert.deepEqual(await api.close(sessionId), invalid)
  calls.length = 0
  for (const id of ["", "a".repeat(65), " a", "é"]) assert.equal((await api.interrupt(id)).ok, false)
  assert.equal((await api.write(sessionId, "")).ok, false)
  assert.equal((await api.write(sessionId, input + "x")).ok, false)
  assert.equal((await api.resize(sessionId, 1_001, 24)).ok, false)
  assert.equal((await api.resize(sessionId, 80, 0.1)).ok, false)
  assert.deepEqual(calls, [])
})

test("the four terminal control commands derive fields, bounds and errors from Rust", () => {
  const root = "desktop/src-tauri/src/commands/"
  const source = root + "pty.rs", validate = root + "validation.rs"
  const controls = root + "authorities/pty/session_controls.rs", plan = root + "authorities/pty_plan.rs"
  const baseline = generateDesktopHost()
  for (const method of ["write", "resize", "interrupt", "close"]) {
    const command = "pty_" + method
    const row = baseline.split("\n").find(line => line.startsWith("  " + command + ": { args:"))
    assert.ok(row && !row.includes("unknown"), command)
    const call = "call('" + command + "', { sessionId"
    assert.throws(() => change("desktop/src-tauri/src/desktop-host-bridge.js", call, call + "Other"), /Desktop PTY/u)
    const route = '"pty.' + method + '" => self.' + method + '(request)'
    assert.throws(() => change(root + "authorities/pty.rs", route, route.replace("self.", "self.wrong_")), /Desktop PTY/u)
  }
  for (const [file, before, after] of [
    [source, "MAXIMUM_WRITE_LENGTH: usize = 64", "MAXIMUM_WRITE_LENGTH: usize = 65"],
    [source, "MAX_VIEWPORT_AXIS: i64 = 1_000", "MAX_VIEWPORT_AXIS: i64 = 1_001"],
    [source, '"codevalanche_pty_input_too_large"', '"other_size"'],
    [source, '"codevalanche_pty_invalid_input"', '"other_input"'],
    [source, '"codevalanche_pty_invalid_session_id"', '"other_id"'],
    [plan, "MIN_COLS: u16 = 2", "MIN_COLS: u16 = 3"],
    [plan, "MIN_ROWS: u16 = 1", "MIN_ROWS: u16 = 2"],
    [plan, "MAX_COLS: u16 = 1000", "MAX_COLS: u16 = 900"],
    [plan, "MAX_ROWS: u16 = 1000", "MAX_ROWS: u16 = 900"],
    [validate, "fn is_pty_session_id(value: &str) -> bool {\n    !value.is_empty()\n        && value.len() <= 64",
      "fn is_pty_session_id(value: &str) -> bool {\n    !value.is_empty()\n        && value.len() <= 65"],
  ]) assert.notEqual(change(file, before, after), baseline, before)
  for (const [file, before, after] of [
    [source, '"data": Data', '"input": Data'],
    [source, '"sessionId": Session, "cols": Axis, "rows": Axis', '"sessionId": Session, "rows": Axis, "cols": Axis'],
    [source, 'data.encode_utf16().count() > MAXIMUM_WRITE_LENGTH', 'data.len() > MAXIMUM_WRITE_LENGTH'],
    [controls, 'ok: self.control(session_id, json!', 'written: self.control(session_id, json!'],
    [controls, 'wire::ResizeAck { ok, cols, rows }', 'wire::ResizeAck { ok, cols: rows, rows: cols }'],
    [controls, 'escalated: step == InterruptStep::Escalate', 'escalated: false'],
    [controls, 'ok: Yes, cancelled_before_spawn,', 'ok: Yes, cancelled: cancelled_before_spawn,'],
    [controls, 'closed: Yes, pid,', 'closed: Yes, other: pid,'],
  ]) assert.throws(() => change(file, before, after), /Desktop PTY/u)
})

test("keymap persistence needs both counts from the exact native receipt", async () => {
  const { publishCodevalancheDesktopMenuKeymap: save, readCodevalancheDesktopKeymapFromHost: get } =
    await import("../../lib/desktop/codevalancheDesktopMenuKeymapClient.ts")
  const calls: unknown[] = []
  let reply: unknown
  const window = { __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: async (name: string, args: unknown) => { calls.push([name, structuredClone(args)]); return reply },
  } }
  runInNewContext(read("desktop/src-tauri/src/desktop-host-bridge.js"), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 36, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const scope = { codevalancheDesktop: Reflect.get(window, "codevalancheDesktop") }
  const keymap = { "open-shortcuts": { chord: null, condition: null } }
  const receipt = { ok: true, persisted: true, count: 0, keymapCount: 1 }
  reply = receipt
  assert.equal(await save(keymap, scope), true)
  assert.deepEqual(calls.pop(), ["menu_keymap_set", { overrides: {}, keymap }])
  for (reply of [
    { ...receipt, error: "unauthorized_sender" }, { ...receipt, accelerators: {} }, { ...receipt, keymapCount: 0 },
    { ...receipt, count: 1 }, { ...receipt, count: -1 }, { ...receipt, persisted: false },
    { ok: false, error: "unauthorized_sender" }, null, {}, Object.create(receipt),
  ]) assert.equal(await save(keymap, scope), false)
  reply = { ok: true, keymap: { ...keymap, unknown: false } }
  assert.deepEqual(await get(scope), { kind: "success", keymap })
  assert.deepEqual(calls.pop(), ["menu_keymap_get", undefined])
  reply = { ok: true, keymap, error: "failed" }
  assert.deepEqual(await get(scope), { kind: "invalid" })
})

test("menu receipt fields, skipped native state and accepted counts follow Rust", () => {
  const contract = "desktop/src-tauri/src/contract.rs"
  const bridge = "desktop/src-tauri/src/desktop-host-bridge.js"
  const result = generateDesktopHost()
  assert.ok(/menu_keymap_set: .*; result: MenuKeymapSetResult \| MenuKeymapRefusal \}/u.test(result))
  for (const [source, before, after] of [
    [contract, "pub keymap_count: usize", "pub keymap_count: bool"],
    [contract, "pub count: usize", "pub saved: usize"],
    [contract, "#[serde(skip)]\n    pub accelerators:", "pub accelerators:"],
    [contract, "ok: persisted,", "ok: true,"],
    [contract, "count: state.accelerators.len()", "count: 0"],
    [contract, "keymap_count: state.keymap.len()", "keymap_count: 0"],
    [contract, '#[error("unauthorized_sender")]', '#[error("other")]'],
    [commandFile, "state.keymap_store.set(overrides, keymap)", "state.other.set(overrides, keymap)"],
    [commandFile, "keymap_count: 0", "keymap_count: 1"],
    [bridge, "invokeRaw('menu_keymap_set', { overrides, keymap })", "invokeRaw('menu_keymap_set', { keymap })"],
  ]) assert.throws(() => change(source, before, after), /Desktop keymap/u)
})

async function fixturePty(methods: Record<string, unknown>) {
  const { CODEVALANCHE_DESKTOP_PTY_BRIDGE_METHODS, resolveCodevalancheDesktopPtyBridge } =
    await import("../../lib/desktop/codevalancheDesktopPtyClient.ts")
  const unused = () => { throw new Error("unexpected PTY call") }
  const pty = { ...Object.fromEntries(CODEVALANCHE_DESKTOP_PTY_BRIDGE_METHODS.map(name => [name, unused])), ...methods }
  const saved = Object.getOwnPropertyDescriptor(globalThis, "codevalancheDesktop")
  try {
    Object.defineProperty(globalThis, "codevalancheDesktop", { value: { pty }, configurable: true })
    const api = resolveCodevalancheDesktopPtyBridge()
    assert.ok(api)
    return api
  } finally {
    if (saved) Object.defineProperty(globalThis, "codevalancheDesktop", saved)
    else Reflect.deleteProperty(globalThis, "codevalancheDesktop")
  }
}

test("PTY replay checks the cursor, UTF-8 bytes, bounded omissions and an ended transcript's lost tail", async () => {
  let reply: unknown
  const calls: unknown[] = []
  const api = await fixturePty({ replay: async (...args: unknown[]) => { calls.push(args); return reply } })
  const id = "pty_1"
  const exact = { status: "exact", requestedFromOffset: 3, fromOffset: 3, toOffset: 9, data: "ă😀", missingBytes: 0, producedBytes: 9, retainedFromOffset: 2 }
  const gap = { ...exact, status: "gap", missingBytes: 2, producedBytes: 11, toOffset: 11 }
  const refused = { ...exact, fromOffset: null, toOffset: null, data: "" }
  const unknown = { ...refused, status: "unknown_session", retainedFromOffset: 0, producedBytes: 0 }
  const invalid = { ok: false, error: "codevalanche_pty_response_invalid", message: null }
  for (const replay of [
    exact, gap, { ...gap, fromOffset: 5, retainedFromOffset: 5 },
    { ...refused, status: "unaligned_cursor" }, unknown,
    { ...refused, status: "ahead_of_production", producedBytes: 2 },
  ]) {
    reply = { ok: true, replay }
    assert.deepEqual(await api.replay(id, 3), reply)
  }
  reply = { ok: true, replay: { ...exact, data: "\ud800\ud800" } }
  assert.deepEqual(await api.replay(id, 3), invalid)
  reply = { ok: true, replay: { ...gap, fromOffset: 11, missingBytes: 8, data: "" } }
  assert.deepEqual(await api.replay(id, 3, 1), reply)
  assert.deepEqual(calls.pop(), [id, 3, 1])
  reply = { ok: true, replay: exact }
  assert.deepEqual(await api.replay(id, 3, 5), invalid)
  assert.deepEqual(await api.replay(id, 3, 6), reply)
  reply = { ok: true, replay: gap }
  assert.deepEqual(await api.replay(id, 3, 10), invalid)
  for (const replay of [
    null, { ...exact, other: 1 }, { ...exact, data: "abc" }, { ...exact, toOffset: 10 },
    { ...exact, requestedFromOffset: 4 }, { ...exact, retainedFromOffset: 4 }, { ...exact, status: "gap" },
    { ...gap, missingBytes: 3 }, { ...unknown, status: "invalid" }, { ...unknown, data: "x" },
    { ...unknown, producedBytes: 2 }, { ...refused, status: "ahead_of_production" },
  ]) {
    reply = { ok: true, replay }
    assert.deepEqual(await api.replay(id, 3), invalid)
  }
  reply = { ok: false, error: "host_authority_unavailable" }
  assert.deepEqual(await api.replay(id, 3), reply)
  calls.length = 0
  for (const n of [0, -1, 0.1, 65_537, Infinity]) assert.equal((await api.replay(id, 3, n)).ok, false)
  for (const n of [-1, 0.1, 2 ** 53, Infinity]) assert.equal((await api.replay(id, n)).ok, false)
  assert.equal((await api.replay("?", 0)).ok, false)
  assert.deepEqual(calls, [])
})

test("PTY subscribers receive only complete native data and exit events and keep the original unsubscribe", async () => {
  let send: (event: unknown) => void = () => { throw new Error("missing subscriber") }
  let stopped = 0
  const api = await fixturePty({ subscribe: (callback: typeof send) => { send = callback; return () => stopped++ } })
  const seen: unknown[] = []
  const stop = api.subscribe(event => seen.push(event))
  const totalDrops = { droppedBytes: 7, droppedChunks: 1 }
  const sessionId = "pty_2"
  const data = { type: "data", sessionId, data: "ă", fromOffset: 9, toOffset: 11, drops: null }
  const exit = { type: "exit", sessionId, exitCode: 0, signal: null, endedAt: "2026-01-02T03:04:05.000Z",
    closedByUser: false, totalDrops, redactedSpans: 0, nativeOperationResults: [], redactionFailedBytes: 0 }
  for (const event of [null, { ...data, drops: {} }, { ...data, toOffset: 10 }, { ...data, sessionId: "" },
    { ...data, extra: true }, { ...exit, totalDrops: null }, { ...exit, exitCode: 0.5 }, { ...exit, signal: 1 },
    { ...exit, nativeOperationResults: [1] }, { ...exit, endedAt: "later" }, { ...exit, redactionFailedBytes: -1 }]) send(event)
  assert.deepEqual(seen, [])
  send(data)
  send({ ...data, drops: totalDrops })
  send(exit)
  assert.deepEqual(seen, [data, { ...data, drops: totalDrops }, exit])
  stop()
  send(data)
  send(exit)
  stop()
  assert.deepEqual(seen, [data, { ...data, drops: totalDrops }, exit])
  assert.equal(stopped, 1)
})

test("PTY replay and stream projections follow Rust metadata and reject divergent transports", () => {
  const root = "desktop/src-tauri/src/"
  const replay = root + "commands/authorities/pty_replay.rs"
  const stream = root + "commands/authorities/pty/host_session.rs"
  const baseline = generateDesktopHost()
  assert.doesNotMatch(baseline, /pty_replay: .*result: unknown/u)
  for (const [file, before, after] of [
    [root + "commands/pty.rs", 'REPLAY_MAX_BYTES: i64 = 64 * 1024', 'REPLAY_MAX_BYTES: i64 = 32 * 1024'],
    [replay, 'Self::Gap => "gap"', 'Self::Gap => "short"'],
  ]) assert.notEqual(change(file, before, after), baseline)
  for (const [file, before, after] of [
    [replay, 'pub missing_bytes: u64', 'pub missing_bytes: u32'],
    [replay, 'data: String => "data"', 'status: String => "data"'],
    [root + "commands/authorities/pty/session_controls.rs", 'replay: resolved', 'replay: resolved.data'],
    [root + "commands/pty.rs", '"maxBytes": Bytes', '"limit": Bytes'],
    [root + "desktop-host-bridge.js", 'maxBytes === undefined', 'maxBytes === 0'],
    [root + "desktop-host-bridge.js", "subscribe('codevalanche-desktop:pty-event'", "subscribe('other'"],
    [stream, 'data: &redacted.text', 'data: &other.text'],
    [stream, 'signal: ()', 'signal: 0'],
    [stream, 'redacted_spans: runtime.redacted_spans', 'redacted_spans: 0'],
  ]) assert.throws(() => change(file, before, after), /PTY stream/u)
})

const fixturePtyOwner = { kind: "user", seam: "user_terminal_ui", agentId: null, agentLabel: null, agentRunId: null }
const fixturePtySession = {
  sessionId: "pty_4", pid: 0, cwd: "fixture", workspaceRoot: "fixture", workspaceId: null, shell: "bash",
  owner: fixturePtyOwner, startedAt: "2026-01-02T03:04:05.000Z", producedBytes: 2,
  totalDrops: { droppedBytes: 0, droppedChunks: 0 }, redactedSpans: 0, nativeOperationResults: [],
}
const ptyInvalidReply = { ok: false, error: "codevalanche_pty_response_invalid", message: null }

test("PTY directory validates live, ended and restored rows as one snapshot before Studio adopts them", async () => {
  const { resolveCodevalancheDesktopPtyDirectory } = await import("../../lib/desktop/codevalancheDesktopPtyClient.ts")
  let reply: unknown
  const api = await fixturePty({ list: async () => reply })
  const live = { ...fixturePtySession, workspaceId: "project", scrollbackBytes: 1, retainedFromOffset: 1, redactionFingerprints: [], redactionFailedBytes: 0 }
  const ended = { ...fixturePtySession, sessionId: "pty_5", state: "ended", endedAt: null, exitCode: null, signal: null, closedByUser: true }
  const restored = { ...ended, sessionId: "pty_6", endedAt: "2026-01-02T03:04:05.123Z", exitCode: -1, closedByUser: false }
  const valid = { ok: true, sessions: [live], ended: [ended, restored], supportsBoundedReplay: true }
  reply = valid
  const directory = await api.list()
  assert.deepEqual(directory, valid)
  assert.deepEqual(resolveCodevalancheDesktopPtyDirectory(directory), { live: [live], ended: [ended, restored], unavailable: false })
  // Restored sessions may predate any project attribution.
  const unassigned = { ...live, sessionId: "older", workspaceRoot: "", workspaceId: null }
  reply = { ...valid, sessions: [live, unassigned] }
  assert.deepEqual(await api.list(), reply)
  reply = { ...valid, sessions: [{ ...unassigned, workspaceId: "project" }] }
  assert.equal((await api.list()).ok, false)
  for (reply of [
    null, { ok: true }, { ...valid, supportsBoundedReplay: false }, { ...valid, ended: Array(1) },
    { ...valid, sessions: [live, live] }, { ...valid, ended: [{ ...ended, sessionId: live.sessionId }] },
    { ...valid, sessions: [{ ...live, scrollbackBytes: 2 }] }, { ...valid, sessions: [{ ...live, pid: -1 }] },
    { ...valid, sessions: [{ ...live, workspaceId: "" }] }, { ...valid, sessions: [{ ...live, owner: {} }] },
    { ...valid, ended: [{ ...ended, state: "running" }] }, { ...valid, ended: [{ ...ended, exitCode: 0.1 }] },
    { ...valid, ended: [{ ...ended, signal: 1 }] }, { ...valid, ended: [{ ...ended, secret: "extra" }] },
    { ...valid, ended: Array.from({ length: 33 }, (_, i) => ({ ...ended, sessionId: "ended_" + i })) },
  ]) {
    const result = await api.list()
    assert.deepEqual(result, ptyInvalidReply)
    assert.equal(resolveCodevalancheDesktopPtyDirectory(result).unavailable, true)
  }
  reply = { ok: false, error: "unauthorized_sender" }
  assert.deepEqual(await api.list(), reply)
})

test("PTY plans preserve blocked explanations and match Rust viewport, owner and shell metadata", async () => {
  let reply: unknown
  const calls: unknown[] = []
  const api = await fixturePty({ plan: async (request: unknown) => { calls.push(request); return reply } })
  const request = { workspaceRoot: "fixture", workspaceId: "project", cols: 0 }
  const plan = { workspaceRoot: "fixture", cwd: "fixture", shell: "bash", invocation: { executable: "/bin/bash", args: ["-l"] },
    owner: fixturePtyOwner, risk: "allow", reason: null, cols: 2, rows: 24 }
  const allowed = { ok: true, sessionId: "pty_1", plan }
  reply = allowed
  assert.deepEqual(await api.plan({ ...request, shell: undefined }), reply)
  assert.deepEqual(calls.pop(), request)
  const blocked = { ...plan, cwd: "", risk: "blocked", reason: "fixture", cols: 0, rows: 0 }
  reply = { ...allowed, plan: blocked }
  assert.deepEqual(await api.plan({ ...request, shell: "zsh" }), reply)
  reply = allowed
  assert.deepEqual(await api.plan({ ...request, shell: "zsh" }), ptyInvalidReply)
  const absolute = { ...request, workspaceRoot: "/project" }
  const located = { ...plan, workspaceRoot: "/project", cwd: "/project" }
  reply = { ...allowed, plan: located }
  assert.deepEqual(await api.plan({ ...absolute, workspaceRoot: "/old/../project/" }), reply)
  assert.deepEqual(await api.plan({ ...absolute, cwd: "/project/nested" }), ptyInvalidReply)
  assert.deepEqual(await api.plan({ ...absolute, workspaceRoot: "/other" }), ptyInvalidReply)
  reply = { ...allowed, plan: { ...located, cwd: "/other" } }
  assert.deepEqual(await api.plan(absolute), ptyInvalidReply)
  reply = { ...allowed, plan: { ...located, workspaceRoot: "E:\\one", cwd: "E:\\one", shell: "cmd",
    invocation: { executable: "cmd.exe", args: ["/d", "/q"] } } }
  assert.deepEqual(await api.plan({ ...request, workspaceRoot: "E:/one/" }), reply)
  assert.deepEqual(await api.plan({ ...request, workspaceRoot: "E:/two" }), ptyInvalidReply)
  for (const other of [
    { ...plan, cols: 0 }, { ...plan, rows: 25 }, { ...plan, invocation: { ...plan.invocation, args: [] } },
    { ...plan, workspaceId: "extra" }, { ...blocked, reason: null }, { ...blocked, rows: 1 },
    { ...plan, risk: "approval_required" }, { ...plan, owner: { ...fixturePtyOwner, agentId: "fixture" } },
  ]) {
    reply = { ...allowed, plan: other }
    assert.deepEqual(await api.plan(request), ptyInvalidReply)
  }
  calls.length = 0
  for (const bad of [{ workspaceRoot: "" }, { ...request, workspaceId: "x".repeat(129) }, { ...request, cwd: "\0" },
    { ...request, cols: 1001 }, { ...request, owner: fixturePtyOwner }, { ...request, shell: "unknown" },
    Object.defineProperty({}, "workspaceRoot", { get() { throw new Error("getter must not execute") }, enumerable: true }),
  ]) assert.equal((await Reflect.apply(api.plan, api, [bad])).ok, false)
  assert.deepEqual(calls, [])
})

test("PTY start keeps native failures, correlates receipts and never upgrades a cancellation", async () => {
  let reply: unknown
  const calls: unknown[] = []
  const api = await fixturePty({ start: async (request: unknown) => { calls.push(request); return reply } })
  const { sessionId, pid, startedAt, owner } = fixturePtySession
  const environment = { allowedNames: ["NAME"], refusedNames: [], withheldCount: 1 }
  const started = { ok: true, sessionId, pid, startedAt, owner, environment }
  const request = { sessionId, cols: 0, rows: 24 }
  reply = started
  assert.deepEqual(await api.start(request), started)
  assert.deepEqual(calls.pop(), request)
  assert.deepEqual(await api.start({ sessionId, approved: false }), ptyInvalidReply)
  for (reply of [
    { ...started, sessionId: "other" }, { ...started, startedAt: "" }, { ...started, pid: 2 ** 32 },
    { ...started, owner: { ...owner, seam: "other" } }, { ...started, environment: { ...environment, values: [] } },
    { ...started, environment: { ...environment, allowedNames: [1] } }, { ...started, environment: { ...environment, withheldCount: -1 } },
  ]) assert.deepEqual(await api.start(request), ptyInvalidReply)
  for (const code of ["approval_required", "native_unavailable", "start_failed", "no_authorized_plan", "session_exists"]) {
    reply = { ok: false, error: "codevalanche_pty_" + code, message: null }
    assert.deepEqual(await api.start({ sessionId, approved: false }), reply)
  }
  const ordering = { ok: false, error: "codevalanche_pty_start_failed", reason: "startup_ordering_unavailable", message: null }
  reply = ordering
  assert.deepEqual(await api.start(request), ordering)
  for (reply of [{ ...ordering, reason: "other" }, { ...ordering, error: "codevalanche_pty_native_unavailable" },
    { ...ordering, message: "extra" }, { ...ordering, extra: true }]) {
    assert.deepEqual(await api.start(request), ptyInvalidReply)
  }
  calls.length = 0
  for (const bad of [{ sessionId, cols: 0 }, { sessionId, rows: 2 }, { sessionId, approved: true },
    { ...request, sessionId: "?" }, { ...request, cols: 1.5 }, { ...request, owner },
  ]) assert.equal((await Reflect.apply(api.start, api, [bad])).ok, false)
  assert.deepEqual(calls, [])
})

test("PTY lifecycle generation follows Rust declarations and the two producers of ended rows", () => {
  const root = "desktop/src-tauri/src/"
  const src = root + "commands/"
  const authority = src + "authorities/pty.rs", plan = src + "authorities/pty_plan.rs"
  const records = src + "authorities/pty/session_controls.rs"
  const baseline = generateDesktopHost()
  for (const method of ["list", "plan", "start"]) {
    const row = baseline.split("\n").find(line => line.startsWith("  pty_" + method + ": { args:"))
    assert.ok(row && !row.includes("unknown"), method)
    const call = (method === "list" ? "noArgs('" : "call('") + "pty_" + method + "'"
    assert.throws(() => change(root + "desktop-host-bridge.js", call, call + " /*changed*/"), /PTY lifecycle/u)
  }
  for (const [file, before, after] of [
    [authority, "MAX_ENDED_SESSIONS: usize = 32", "MAX_ENDED_SESSIONS: usize = 31"],
    [authority, '"codevalanche_pty_native_unavailable"', '"codevalanche_pty_other_native"'],
    [plan, "DEFAULT_ROWS: u16 = 24", "DEFAULT_ROWS: u16 = 23"],
    [src + "pty.rs", "MAX_WORKSPACE_ID_LENGTH: usize = 128", "MAX_WORKSPACE_ID_LENGTH: usize = 127"],
    ["desktop/native/rust/codevalanche-platform/src/pty.rs", '"bash" => ("/bin/bash", &["-l"])', '"bash" => ("/bin/bash", &["-i"])'],
  ]) assert.notEqual(change(file, before, after), baseline)
  for (const [file, before, after] of [
    [records, 'workspace_id: session.plan.workspace_id', 'project: session.plan.workspace_id'],
    [records, 'scrollback_bytes: runtime.replay.retained_bytes()', 'scrollback_bytes: 0'],
    [records, 'supports_bounded_replay: Yes', 'supports_bounded_replay: No'],
    [src + "authorities/pty_transcripts.rs", '"pid": 0,', '"pid": 1,'],
    [src + "pty.rs", '"approved": Approved, "cols": Axis, "rows": Axis', '"approved": Approved, "cols": Axis'],
    [src + "pty.rs", '"cwd": Text(MAX_PATH_LENGTH), "shell": Shell', '"cwd": Text(MAX_PATH_LENGTH)'],
    [authority, 'plan: (&plan).into()', 'plan: (&other).into()'],
    [authority, 'owner: wire::Stamp(&plan.owner)', 'owner: wire::Stamp(&other)'],
    [authority, 'withheld_count: environment.receipt.withheld_names.len()', 'withheld_count: 0'],
    [plan, '#[serde(skip)]', '#[serde(rename = "project")]'],
    [plan, 'pub reason: Option<String>', 'pub reason: String'],
    [plan, 'seam: "user_terminal_ui"', 'seam: "other"'],
  ]) assert.throws(() => change(file, before, after), /PTY lifecycle/u)
})

test("power status and sleep events are read through the Studio client without invoking the OS", async () => {
  const { readCodevalancheDesktopPowerStatus: status, subscribeCodevalancheDesktopPowerEvents: subscribe } =
    await import("../../lib/desktop/codevalancheDesktopPowerClient.ts")
  const frame = {
    type: "status", held: true, activeTaskCount: 1, lidCloseAction: "do_nothing", powerSource: "ac",
    capabilities: { systemRequiredRequest: true, lidPolicyRead: false },
    scope: "system_required_only", preventsIdleSleep: true, preventsDisplaySleep: false, overridesManualSleep: false,
    overridesLidClose: false, overridesShutdown: false, overridesLowBattery: false, overridesPolicy: false, executesWhileSuspended: false,
  }
  // The host frame and the activity snapshot come from two separate reads.
  const snapshot = { ok: true, status: frame, authorityAvailable: true, activeTaskCount: 2, holdReason: "holding", activityState: "active" }
  let raw: unknown = snapshot
  let send: (value: unknown) => void = () => { throw new Error("not subscribed") }
  let stopped = 0
  const power = {
    getStatus: async () => raw, onEvent: (callback: typeof send) => { send = callback; return () => stopped++ },
  }
  const saved = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { value: { codevalancheDesktop: { power } }, configurable: true })
  try {
    assert.deepEqual(await status(), snapshot)
    for (raw of [
      null, { ok: true, activeTaskCount: 1 }, { ...snapshot, holdReason: "none" }, { ...snapshot, activityState: "unknown" },
      { ...snapshot, activeTaskCount: 0 }, { ...snapshot, holdReason: "no_qualifying_work" },
      { ...snapshot, authorityAvailable: 1 }, { ...snapshot, activeTaskCount: 0.1 }, { ...snapshot, extra: true },
      { ok: false, error: "host_frame_refused", activeTaskCount: -1, authorityAvailable: true },
    ]) assert.deepEqual(await status(), { ok: false, error: "power_result_invalid", authorityAvailable: false, activeTaskCount: 0 })
    for (const patch of [
      { activeTaskCount: 0 }, { activeTaskCount: 2 ** 32 }, { scope: "all" }, { lidCloseAction: "other" },
      { powerSource: "battery" }, { held: 1 }, { capabilities: { ...frame.capabilities, other: 1 } }, { type: "hold" },
      ...Object.entries(frame).filter(([key, value]) => key !== "held" && typeof value === "boolean").map(([key, value]) => ({ [key]: !value })),
    ]) {
      raw = { ...snapshot, status: { ...frame, ...patch } }
      assert.equal((await status()).ok, false)
    }
    raw = { ok: false, error: "host_unavailable", activeTaskCount: 1, authorityAvailable: false }
    assert.deepEqual(await status(), raw)
    for (const error of ["unauthorized_sender", "host_authority_unavailable", "power_request_invalid", "power_result_invalid"]) {
      raw = { ok: false, error }
      assert.deepEqual(await status(), { ok: false, error, authorityAvailable: false, activeTaskCount: 0 })
    }
    const seen: unknown[] = []
    const stop = subscribe(event => seen.push(event))
    const event = { type: "sleepInterruption", suspendedAtMs: 1, resumedAtMs: null, activeTaskCountAtSuspend: 0,
      executedWhileSuspended: false, reconciled: true }
    for (const patch of [
      { suspendedAtMs: 0 }, { suspendedAtMs: 2 ** 53 }, { resumedAtMs: -1 }, { activeTaskCountAtSuspend: 0.1 },
      { executedWhileSuspended: true }, { reconciled: "yes" }, { extra: true }, { type: "other" },
    ]) send({ ...event, ...patch })
    send(event)
    send({ ...event, resumedAtMs: 2 })
    stop()
    assert.equal(stopped, 1)
    assert.deepEqual(seen, [event, { ...event, resumedAtMs: 2 }])
  } finally {
    if (saved) Object.defineProperty(globalThis, "window", saved)
    else Reflect.deleteProperty(globalThis, "window")
  }
})

test("power status, scope and sleep event projections follow their native producers and adapters", () => {
  const root = "desktop/src-tauri/src/"
  const native = "desktop/native/rust/codevalanche-windows-power/src/lib.rs"
  const power = root + "commands/power.rs", authority = root + "commands/authorities/power.rs"
  const baseline = generateDesktopHost()
  assert.doesNotMatch(baseline, /power_get_status: .*result: unknown/u)
  for (const [file, before, after] of [
    [root + "desktop-host-bridge.js", "noArgs('power_get_status')", "noArgs('other')"],
    [root + "desktop-host-bridge.js", "subscribe('codevalanche-desktop:power-event'", "subscribe('other'"],
    [native, "pub prevents_idle_sleep: bool", "pub prevents_idle_sleep: u32"],
    [native, "overrides_manual_sleep: false", "overrides_manual_sleep: true"],
    [native, "pub resumed_at_ms: Option<u64>", "pub resumed_at_ms: u64"],
    [native, 'kind: "sleepInterruption"', 'kind: "other"'],
    [native, "pub lid_policy_read: bool", "pub policy_read: bool"],
    [native, 'LidCloseAction::Sleep => "sleep"', 'LidCloseAction::Sleep => "other"'],
    [native, 'PowerSource::Dc => "dc"', 'PowerSource::Dc => "other"'],
    [power, 'is("overridesLidClose", false)', 'is("overridesLidClose", true)'],
    [authority, "activity_state: ActivityState(activity_state", "state: ActivityState(activity_state"],
    [authority, '"power.getStatus" => self.get_status()', '"power.getStatus" => self.other()'],
  ]) assert.throws(() => change(file, before, after), /Desktop power/u)
  assert.notEqual(change(power, '"power_result_invalid"', '"other_result"'), baseline)
})

test("workspace dialogs send null and only return an explicit native selection, cancellation or refusal", async () => {
  const { pickCodevalancheDesktopWorkspaceFolderFromGlobal: pick, createCodevalancheDesktopWorkspaceFolderFromGlobal: create } =
    await import("../../lib/desktop/codevalancheDesktopModeClient.ts")
  const calls: unknown[] = []
  let raw: unknown
  const window = { __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: async (name: string, args: unknown) => { calls.push([name, structuredClone(args)]); return raw },
  } }
  runInNewContext(read("desktop/src-tauri/src/desktop-host-bridge.js"), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 36, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const desktop = { codevalancheDesktop: Reflect.get(window, "codevalancheDesktop") }
  const picked = (path: string) => ({ ok: true, canceled: false, path })
  let getterCalls = 0
  for (const [command, invoke] of [["pick_workspace_folder", pick], ["create_workspace_folder", create]] as const) {
    for (const folder of [
      "/", "/folder with spaces", "E:\\work\\Project\\", "E:/work/" + "🌍".repeat(120), "\\\\fixture\\work\\app",
      "/" + "ă".repeat(16_383),
    ]) {
      raw = picked(folder)
      const result = await invoke(desktop)
      assert.equal(result.ok, true)
      assert.equal(result.canceled, false)
      assert.equal(result.path, folder)
      assert.deepEqual(calls.pop(), [command, { request: null }])
    }
    raw = { ok: true, canceled: true, path: null }
    const canceled = await invoke(desktop)
    assert.deepEqual([canceled.ok, canceled.canceled, canceled.path], [true, true, null])
    for (const error of ["workspace_picker_unavailable", "workspace_picker_main_thread", "workspace_picker_path_invalid", "unauthorized_sender"]) {
      raw = { ok: false, canceled: false, path: null, error }
      assert.deepEqual(await invoke(desktop), { ...raw, status: "refused" })
    }
    for (const error of ["unauthorized_sender", "host_authority_unavailable", "workspace_selection_request_invalid", "workspace_selection_result_invalid"]) {
      raw = { ok: false, error }
      assert.deepEqual(await invoke(desktop), { ok: false, canceled: false, path: null, status: "refused", error })
    }
    for (raw of [
      null, { ok: true, path: "/missing" }, { ok: true, canceled: false, path: null },
      { ok: true, canceled: true, path: "/other" }, { ...picked("/folder"), pickerProof: "extra" },
      { ...picked("/folder"), error: "extra" }, { ...picked("/folder"), ok: false }, { ok: false, error: "other" },
      { ...picked("/folder"), get path() { getterCalls++; return "/folder" } },
      ...["", "relative", "E:relative", "/project/../folder", "E:\\folder\\.\\x", "/bad\0", " /folder", "/folder ",
        "/folder\u0085", "/folder\ud800", "/" + "ă".repeat(16_383) + "x"].map(picked),
    ]) {
      const result = await invoke(desktop)
      assert.equal(result.ok, false)
      assert.equal(result.path, null)
      assert.equal(result.canceled, false)
      assert.equal(result.pickerProof, undefined)
      assert.ok(result.error)
    }
    assert.equal(getterCalls, 0)
    const missing = await invoke({})
    assert.deepEqual([missing.status, missing.ok], ["unavailable", false])
  }
})

test("both workspace receipts follow Rust null requests, canonical paths and dialog outcomes", () => {
  const root = "desktop/src-tauri/src/"
  const boundary = root + "commands/workspace_selection.rs"
  const validation = root + "commands/validation.rs", shim = root + "host_bridge.rs", bridge = root + "desktop-host-bridge.js"
  const baseline = generateDesktopHost()
  for (const method of ["pick", "create"]) {
    const command = method + "_workspace_folder"
    assert.ok(baseline.includes(command + ": { args: { request: null }; result: " + "SelectionReply<" + JSON.stringify(command) + ">" + " }"))
    const adapter = method + "WorkspaceFolder: () => noArgs('" + command + "')"
    assert.throws(() => change(bridge, adapter, adapter.replace("noArgs", "call")), /Desktop workspace/u)
    const route = command + ' => ("' + method + 'WorkspaceFolder", HostGroup::WorkspaceSelection)'
    assert.throws(() => change(shim, route, route.replace("WorkspaceSelection", "Other")), /Desktop workspace/u)
  }
  assert.notEqual(change(validation, "value.len() > 32_767", "value.len() > 32_768"), baseline)
  for (const valid of [selectionReplies.pick_workspace_folder, selectionReplies.create_workspace_folder]) {
    for (const response of [
      { ok: false, error: "changed_request" }, { ok: false, error: "changed_result" },
      { ok: false, canceled: false, path: null, error: "other_dialog" },
      { ok: false, canceled: false, path: null, error: "workspace_picker_other" },
      { ok: true, canceled: false, path: null }, { ok: true, canceled: false, other: "/fixture" },
      { ok: false, canceled: false, path: null, message: "unauthorized_sender" },
      { ok: true, canceled: true }, { ok: true, canceled: true, path: null, error: "workspace_picker_unavailable" },
    ]) assert.equal(valid(response), false)
  }
  for (const [file, before, after] of [
    [bridge, "const noArgs = (command) => core.invoke(command, { request: null })", "const noArgs = (command) => core.invoke(command, { request: {} })"],
    [boundary, 'empty_request(request, REQUEST_INVALID)', 'Ok(())'],
    [boundary, 'if !is_canonical_absolute_path(path_value)', 'if false'],
    [validation, 'segment == "." || segment == ".."', 'segment == "."'],
  ]) assert.throws(() => change(file, before, after), /Desktop workspace/u)
})

test("the read-only sidecar diagnostic contract accepts native states and refuses partial or contradictory frames", async () => {
  const { readDesktopSidecarAnswer: decode } = await import("../../lib/generated/contracts/desktop-host/index.ts")
  const calls: unknown[] = []
  let raw: unknown
  const window = { __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: async (name: string, args: unknown) => { calls.push([name, structuredClone(args)]); return raw },
  } }
  runInNewContext(read("desktop/src-tauri/src/desktop-host-bridge.js"), {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 36, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const api = Reflect.get(window, "codevalancheDesktop").sidecar
  const frame = {
    status: "healthy", restartAttempt: 0, maxRestarts: 0, reason: "ready",
    proxyState: "unknown", identityMode: "unknown", sessionState: "unknown",
  }
  for (raw of [
    frame, { ...frame, restartAttempt: 100, maxRestarts: 100 }, { ...frame, status: "stopped", reason: "shutdown", proxyState: "stopped" },
    { ...frame, status: "dead", reason: "process_exit" },
    { ...frame, status: "restarting", restartAttempt: 2, maxRestarts: 2, reason: "runtime_failure" },
    { ok: false, error: "unauthorized_sender" }, { ok: false, error: "host_authority_unavailable" },
    { ok: false, error: "sidecar_state_unavailable" }, { ok: false, error: "security_state_result_invalid" },
  ]) {
    assert.deepEqual(decode(await api.getState()), raw)
    assert.deepEqual(calls.pop(), ["sidecar_get_state", { request: null }])
  }
  for (raw of [
    null, { ok: true }, { ok: false, error: "other" }, { ...frame, ok: true }, { ...frame, status: "other" },
    { ...frame, reason: "other" }, { ...frame, sessionState: null }, { ...frame, proxyState: "" },
    { ...frame, identityMode: "other" }, { ...frame, restartAttempt: 1 }, { ...frame, maxRestarts: 0.1 },
    { ...frame, restartAttempt: -1 }, { ...frame, maxRestarts: 101 }, { ...frame, maxRestarts: 2 ** 32 }, { ...frame, extra: true },
    { ...frame, get reason() { throw new Error("must not access") } },
  ]) assert.equal(decode(await api.getState()), null)
})

test("sidecar diagnostic fields, counters and enum spellings derive from the two native producers", () => {
  const root = "desktop/src-tauri/src/"
  const boundary = root + "commands/security_state.rs"
  const producer = root + "commands/authorities/security_state/sidecar_state.rs"
  const status = root + "sidecar_supervisor/status.rs"
  const baseline = generateDesktopHost()
  assert.ok(baseline.includes("sidecar_get_state: { args: { request: null }; result: DesktopSidecarAnswer }"))
  for (const [file, before, after] of [
    [root + "desktop-host-bridge.js", "getState: () => noArgs('sidecar_get_state')", "getState: () => noArgs('other')"],
    [root + "host_bridge.rs", 'sidecar_get_state => ("sidecar.getState", HostGroup::SecurityState)', 'sidecar_get_state => ("sidecar.getState", HostGroup::Other)'],
    [status, 'Self::Starting => "starting"', 'Self::Starting => "unknown"'],
    [status, 'Self::Shutdown => "shutdown"', 'Self::Shutdown => "unknown"'],
    [status, 'pub restart_attempt: u32', 'pub restart_attempt: i64'],
    [producer, 'max_restarts: 0', 'max_restarts: 1'],
    [producer, 'reason: snapshot.reason.as_str()', 'reason: snapshot.phase.as_str()'],
    [producer, 'snapshot.restart_attempt.min(snapshot.max_restarts)', 'snapshot.restart_attempt'],
    [boundary, 'attempt >= 0 && attempt <= maximum', 'attempt >= 0'],
    [boundary, 'enum_field(object, "reason", SIDECAR_REASONS, RESULT_INVALID)', 'enum_field(object, "reason", SIDECAR_STATUSES, RESULT_INVALID)'],
  ]) assert.throws(() => change(file, before, after), /Desktop sidecar/u)
  assert.notEqual(change(boundary,
    "const MAX_SIDECAR_RESTARTS: i64 = 100", "const MAX_SIDECAR_RESTARTS: i64 = 99"), baseline)
  for (const [before, after] of [
    ['"sidecar_state_unavailable"', '"sidecar_other_failure"'],
    ['"security_state_result_invalid"', '"sidecar_other_invalid"'],
  ]) assert.notEqual(change(boundary, before, after), baseline)
})
