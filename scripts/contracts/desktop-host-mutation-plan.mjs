// Independent expected identities and reasons for the DesktopHost gate.
// The mutation runner supplies observations. It never decides its own coverage.
import { sameSet } from "./operation-inventory-tauri.mjs"

export const desktopWitnesses = Object.freeze([
  "create_workspace_folder", "pick_workspace_folder", "pty_write",
])

// Static route edits are intentionally broader than consumer witnesses.
// Keep the expected diagnostics independent of the mutation runner.
function direct(name) {
  return [name, "Missing Rust signature " + name, "Missing Studio call " + name]
}

function routed(name, prefix = "") {
  return [name, prefix + "Desktop path mismatch " + name, prefix + "Missing Studio call " + name]
}

const routeChecks = [
  ...["app_icon_get", "app_icon_set", "get_build_info"].map(name => [name, "Desktop platform: " + name]),
  ...["app_icon_set_badge", "notifications_publish", "power_open_windows_power_settings"]
    .map(name => routed(name)),
  ["window_material_set", "Desktop path mismatch window_material_set", "Desktop platform: inactive material"],
  ["power_get_status", "Desktop power: status route"],
  ["sidecar_get_state", "Desktop sidecar: route"],
  ["user_browser_set_tab_cutouts", "Desktop window: cutout route"],
  ...["create", "pick"].map(verb => [verb + "_workspace_folder", "Desktop workspace: " + verb + "WorkspaceFolder"]),
  ...["pty_close", "pty_interrupt", "pty_resize", "pty_write"].map(name => routed(name, "Desktop PTY: ")),
  ...["list", "plan", "start"].map(method => ["pty_" + method, "Desktop PTY lifecycle: " + method]),
  ["pty_replay", "Desktop PTY stream: route"],
  ...["host_load_snapshot", "host_load_unwatch", "host_load_watch"]
    .map(name => [name, "Host load: " + name, "Host load: adapter " + name]),
  ["menu_keymap_set", "Desktop keymap: arguments", "Desktop keymap: bridge"],
  ["menu_run_shell_action", "Desktop window: signature menu_run_shell_action", "Desktop window: adapter runMenuShellAction"],
  ["window_close_gate", "Desktop window: signature window_close_gate", "Desktop window: adapter closeGate"],
  ...[
    "attachment_selection_pick", "boot_report_milestone", "diagnostic_export_save", "list_workspace_editors",
    "menu_keymap_get", "open_external", "open_workspace_in_editor", "reveal_workspace",
    "voice_synthesis_list_voices", "voice_synthesis_speak",
  ].map(direct),
  // The caption projection reads each command before the shared signature check.
  ...["window_close", "window_minimize", "window_toggle_maximize"]
    .map(name => [name, "Caption result " + name, "Caption adapter " + name]),
]
export const desktopRoutes = Object.freeze(routeChecks.map(([name]) => name))

function requireCase(condition, message) {
  if (!condition) throw new Error("DesktopHost mutation plan: " + message)
}

export function desktopMutationPlan(operations) {
  const commands = operations.filter(row => row.transport === "tauri" && row.explicitUi &&
    !/^tauri:(account_auth_|updates_|computer_use_)/u.test(row.id))
  const names = commands.map(row => {
    requireCase(/^tauri:\w+$/u.test(row.id) && !row.private && row.signature, "missing Studio signature " + row.id)
    return row.id.slice("tauri:".length)
  }).sort()
  requireCase(names.length >= 101 && new Set(names).size === names.length, "incomplete or duplicate Studio inventory")
  const groups = {
    sync: new Map(), native: new Map(), adapter: new Map(), controls: new Map(),
    limitWitnesses: new Map(), callers: new Map(),
  }
  for (const name of names) {
    for (const cell of ["args", "result"]) {
      groups.sync.set("tauri:" + name + ":type/" + cell + "/type", "artifact:" + name + ":" + cell)
    }
  }
  // One owner edit can have multiple independent consumers.
  for (const owner of ["workspace", "pty"]) groups.native.set("owner:" + owner + ":limit", "projection:" + owner)
  for (const [name, native, adapter = native] of routeChecks) {
    const id = "tauri:" + name
    requireCase(names.includes(name) && !groups.adapter.has(id + ":adapter-route"), "missing or repeated route " + name)
    groups.native.set(id + ":native-route", native)
    groups.adapter.set(id + ":adapter-route", adapter)
  }
  for (const name of desktopWitnesses) {
    requireCase(desktopRoutes.includes(name), "missing witness " + name)
    const id = "tauri:" + name
    const terminal = name === "pty_write"
    groups.controls.set(id + ":valid", "accepted")
    groups.controls.set(id + ":malformed", "refused:receipt")
    groups.controls.set(id + ":edge", "accepted:edge")
    groups.controls.set(id + ":over", terminal ? "refused:before-send" : "refused:path")
    groups.limitWitnesses.set(id + ":regenerated", terminal ? "sent:one-over" : "selected:one-over")
    groups.callers.set(id + ":outgoing", terminal ? "caller:payload" : "caller:command")
    groups.callers.set(id + ":incoming", "caller:lost-receipt")
  }
  return groups
}

export function verifyDesktopMutations(operations, report, verifyCases) {
  const plan = desktopMutationPlan(operations)
  requireCase(report?.ok === true && report.check === "desktop-host-mutations", "missing report")
  sameSet(Object.keys(plan), Object.keys(report.groups), "DesktopHost mutation groups")
  const totals = {}
  for (const [group, reasons] of Object.entries(plan)) {
    totals[group] = verifyCases(report.groups[group], [...reasons.keys()], reasons)
  }
  // Do not add synchronization cells or witnesses to the native mutation count.
  return totals
}
