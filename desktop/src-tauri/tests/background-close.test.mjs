import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { stripTypeScriptTypes } from "node:module"

const read = file => readFileSync(new URL(file, import.meta.url), "utf8")
const src = file => read("../src/" + file)

test("File Exit and X send distinct requests through the shipping bridge", () => {
  const calls = []
  const window = {
    addEventListener() {},
    __TAURI_INTERNALS__: {
      async invoke(command, args) { calls.push([command, args?.signal]) },
      transformCallback() {},
    },
  }
  runInNewContext(src("desktop-host-bridge.js"), { window,
    __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 38, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  calls.length = 0
  const title = read("../../../app/studio/_components/CodevalancheStudioDesktopTitleBar.tsx")
  const handler = title.match(/function requestCodevalancheStudioDesktopExit\(\) \{[\s\S]*?\n\}/)[0]
  runInNewContext(stripTypeScriptTypes(handler) + "\nrequestCodevalancheStudioDesktopExit()", { window })
  window.codevalancheDesktop.windowControls.close()
  assert.deepEqual(calls, [["window_close_gate", "exit"], ["window_close", undefined]])
  const gate = src("window/close_gate.rs").split("pub fn window_close_gate(")[1]
  assert.match(gate, /authorize_studio_caller[\s\S]*signal == CloseGateSignal::Exit[\s\S]*request_exit\(/)
})

test("both native exit menus arm an explicit quit and never bypass the gate", () => {
  assert.match(src("menu/mod.rs"), /ShellAction::ExitApplication => \{\s*let _ = [^;]*request_exit\(&studio\)/)
  assert.match(src("desktop_integration/tray.rs"), /TrayAction::Quit => \{[^}]*request_exit\(&studio\)/)
  assert.match(src("window/close_gate.rs"), /fn request_exit[\s\S]*mark_exit\(true\)[\s\S]*studio\.close\(\)[\s\S]*mark_exit\(false\)/)
})

test("close considers the tray only after hiding, before asking or tearing down", () => {
  const handler = src("lib.rs").split(".on_window_event(move |window, event| {")[1]
  assert.match(handler, /api\.prevent_close\(\)[\s\S]*hide_and_confirm\(window\)[\s\S]*hold_for_the_studio\(window\)/)
  assert.match(src("window/close_gate.rs"), /fn hold_for_the_studio[^}]*background::hold\(window\) \|\| hold_within\(window, ACK_DEADLINE\)/)
  const background = src("desktop_integration/background.rs")
  for (const required of ["tray_by_id", "FEATURE_TRAY_ICON", "session_is_ending", "target_os = \"linux\"",
    "waiting_approval", "waiting_remote_approval", "waiting_user_input"]) assert.ok(background.includes(required), required)
})

test("a tray click, relaunch and notification tap all raise the same Studio", () => {
  assert.ok(src("desktop_integration/tray.rs").includes("super::show_studio(tray.app_handle())"))
  assert.ok(src("window/controls.rs").includes("raise_studio_for_second_launch"))
  assert.match(src("lib.rs"), /raise_studio_for_second_launch\(app\)/)
  assert.match(src("commands/authorities/app_shell_notification_taps.rs"), /show_studio\(&studio\)[\s\S]*BACKGROUND_NOTICE/)
  assert.match(src("desktop_integration/mod.rs"), /get_webview_window\(crate::MAIN_STUDIO_LABEL\)[\s\S]*unminimize\(\)[\s\S]*show\(\)[\s\S]*set_focus\(\)/)
})

test("background lifecycle events share the existing desktop settings and deduplication", () => {
  const alerts = src("native_composition/agents_run_alerts.rs")
  const shell = src("commands/authorities/app_shell.rs")
  assert.match(alerts, /phone_enabled\(\)[\s\S]*phone \|\| background[\s\S]*background, phone\)/)
  assert.match(shell, /background[\s\S]*self\.present_system\(&settings, event, &identity, \(title, body\)/)
  assert.match(shell, /settings\.should_show\(event, focused\)[\s\S]*self\.claim_identity\(identity\)/)
})

test("X can see a newly started native run before the first power observation", () => {
  const background = src("desktop_integration/background.rs")
  assert.match(background, /0 if available => journal_agents\(/)
  assert.match(background, /"running"[\s\S]*"startedAt"/)
})

test("Quit restores the hidden Studio before asking for a decision", () => {
  const gate = src("window/close_gate.rs")
  const model = read("../../../app/studio/_components/codevalancheStudioQuitGateModel.ts")
  const dialog = read("../../../app/studio/_components/useCodevalancheRestartGate.tsx")
  assert.match(dialog, /options\?\.onAsk\?\.\(\)\s+setMix\(protection\)\s+setQuestion\(copy\)/)
  assert.match(model, /input\.confirm\("quit", \{ onAsk: \(\) => input\.send\("showing"\)/)
  assert.match(gate, /CloseGateSignal::Showing => GateStep[\s\S]*GateAction::BringToFront/)
  assert.match(gate, /\(GateAction::BringToFront, Some\(studio\)\)[\s\S]*studio\.show\(\)[\s\S]*studio\.set_focus\(\)/)
})
