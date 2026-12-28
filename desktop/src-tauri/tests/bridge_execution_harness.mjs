// Exercises the Tauri host bridge (`src/desktop-host-bridge.js`) under node and
// prints, as JSON, exactly what each method asks its host for: the invoke
// `command` + `args`, and for each subscription the channel, whether it returns
// an unsubscribe function, and what a delivered frame hands the callback.
//
// The checked-in fixture `bridge-execution.expected.json` is this output
// captured from the real bridge; `bridge_parity.rs` asserts the bridge still
// produces it. Same "generate the corpus from the real thing" pattern as the
// redaction parity corpus — the fixture is not hand-written, it is what the
// bridge did.
//
// WHY AGAINST THE BRIDGE ITSELF. This used to diff the bridge against the
// Electron preload. The preload died in the 2026-08-30 cutover; the bridge is
// the only host authority now, so it is pinned against a captured expectation
// rather than a dead second party. That keeps the full payload / channel /
// unsubscribe coverage the preload-diff bought, minus the second object.

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"
import vm from "node:vm"
import { codevalancheTauriInternalsStub } from "./tauri_internals_stub.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const crateRoot = path.resolve(here, "..")

// The Rust test supplies the exact script `desktop_host_bridge_script()`
// rendered. The fallback keeps this harness directly runnable while developing.
const renderedBridgePath = process.env.CODEVALANCHE_DESKTOP_RENDERED_BRIDGE
let bridgeSource = readFileSync(
  renderedBridgePath || path.join(crateRoot, "src", "desktop-host-bridge.js"),
  "utf8",
)
if (!renderedBridgePath) {
  bridgeSource = bridgeSource
    .replaceAll("__MENU_ACTION_EVENT__", "codevalanche-desktop:menu-action")
    .replaceAll("__PLATFORM__", "windows")
    .replaceAll("__MOBILE_BRIDGE_AVAILABLE__", "false")
    .replaceAll("__RENDERER_DRAWS_CONTROLS__", "true")
    .replaceAll("__STRIP_HEIGHT__", "36")
    .replaceAll("__DRAG_REGION_ATTRIBUTE__", "data-tauri-drag-region")
    // Direct harness execution models this crate's debug test build; Rust's
    // rendered script remains the authority for both debug and release runs.
    .replaceAll("__DEVELOPER_TOOLS_AVAILABLE__", "true")
}

const calls = []
const listeners = []
const sandboxWindow = {
  ...codevalancheTauriInternalsStub({
    invoke: (command, args) => {
      calls.push({ command, args })
      return Promise.resolve(undefined)
    },
    listen: (channel, handler) => {
      listeners.push({ channel, handler })
      return Promise.resolve(() => {})
    },
  }),
}
const sandbox = { window: sandboxWindow, console, Object, Promise, URL }
sandbox.globalThis = sandbox
vm.createContext(sandbox)
vm.runInContext(bridgeSource, sandbox)
const bridge = sandboxWindow.codevalancheDesktop

// Sentinel arguments per method. Values are deliberately distinguishable so a
// transposed argument pair shows up as a payload change rather than passing.
const ARGUMENTS = {
  pickWorkspaceFolder: [],
  pickGithubImportFolder: [],
  createWorkspaceFolder: [],
  "attachmentSelection.pick": ["files"],
  listWorkspaceEditors: [],
  openWorkspaceInEditor: ["C:\\work\\repo", "vscode"],
  revealWorkspace: ["C:\\work\\repo"],
  computerUsePip: ["ws-1", "open", "https://example.com/", "sess-1", 1700000000000],
  realBrowserControl: [{ op: "status", subject: { tenantId: "t-1", userId: "u-1" }, workspaceId: "ws-1", conversationId: "conv-1" }],
  computerUseStatus: [],
  computerUseOpenPermissionSettings: ["screen_recording"],
  computerUseUpsertRule: [{ appId: "app-1", decision: "deny" }],
  computerUseRevokeRule: ["grant-1"],
  computerUseStop: [],
  "hostLoad.watch": ["watcher-1"],
  "hostLoad.unwatch": ["watcher-1"],
  "hostLoad.snapshot": [],
  getBuildInfo: [],
  "voiceSynthesis.listVoices": [],
  "voiceSynthesis.speak": [{ text: "Salut.", voiceId: "voice-1", rate: 1 }],
  openExternal: ["https://example.com/"],
  "notifications.publish": [{ event: "finished", workspaceId: "ws-1" }],
  "secrets.set": ["anthropic", "sk-secret"],
  "secrets.delete": ["anthropic"],
  "secrets.list": [],
  "secrets.connectionsList": [],
  "secrets.connectionCreate": [{ requestId: "123e4567-e89b-42d3-a456-426614174001", providerId: "openai", label: "A" }],
  "secrets.connectionPrepare": [{ connectionId: "cvconn_123e4567-e89b-42d3-a456-426614174000", expectedRevision: 2, expectedActivationId: "activation_previous", patch: { label: "B", enabledForNewRuns: true }, secret: { operation: "set", value: "synthetic-test-key" } }],
  "secrets.connectionActivate": [{ connectionId: "cvconn_123e4567-e89b-42d3-a456-426614174000", mutationId: "mutation_one", expectedRevision: 2, expectedActivationId: "activation_previous" }],
  "secrets.connectionDelete": [{ requestId: "123e4567-e89b-42d3-a456-426614174002", connectionId: "cvconn_123e4567-e89b-42d3-a456-426614174000", expectedRevision: 3, expectedActivationId: "activation_current" }],
  "secrets.connectionDiscard": [{ connectionId: "cvconn_123e4567-e89b-42d3-a456-426614174000", mutationId: "mutation_two" }],
  "windowMaterial.set": ["translucent", "#0b1020"],
  "appIcon.get": [],
  "appIcon.set": ["aurora"],
  "appIcon.setBadge": [2],
  "boot.reportMilestone": ["session.restored", { guest: true }],
  "menuKeymap.get": [],
  "menuKeymap.set": [{ "menu-find": null }, { "menu-find": { chord: null, condition: null } }],
  "sidecar.getState": [],
  "safeReset.preview": [["C:\\work\\a", "C:\\work\\b"]],
  "safeReset.apply": [["C:\\work\\a"], "plan-1"],
  "cliUpdates.update": ["codex"],
  "cliUpdates.install": ["gemini"],
  "cliUpdates.getState": ["codex"],
  "power.getStatus": [],
  "power.publishActivity": [[{ kind: "run", id: "r1" }]],
  "power.openWindowsPowerSettings": [],
  "mobileBridge.enable": [],
  "mobileBridge.disable": [],
  "mobileBridge.getState": [],
  "mobileBridge.openPairing": [],
  "mobileBridge.listDevices": [],
  "mobileBridge.revokeDevice": ["device-1"],
  "mobileBridge.readAudit": [50],
  "mobileBridge.renameDevice": ["device-1", "Kitchen iPad"],
  "mobileBridge.approveDevice": ["device-1"],
  "mobileBridge.revokeAllDevices": [],
  "remotePcs.list": [],
  "remotePcs.connect": ["cva-pair:eyJ2IjozfQ"],
  "remotePcs.check": ["0123456789abcdef"],
  "remotePcs.rename": ["0123456789abcdef", "Birou"],
  "remotePcs.forget": ["0123456789abcdef"],
  "remotePcs.readConversations": ["0123456789abcdef"],
  "remotePcs.send": ["0123456789abcdef", "c1", "Fix the parser"],
  "remotePcs.stop": ["0123456789abcdef", "run_1"],
  "remotePcs.answerApproval": ["0123456789abcdef", "run_1", "ap_1", "allowOnce"],
  "remotePcs.answerQuestion": ["0123456789abcdef", "run_1", "q_1", { q: { selectedOptionIds: ["a"] } }],
  "remotePcs.followRun": ["0123456789abcdef", "run_1"],
  "remotePcs.pendingCommands": ["0123456789abcdef"],
  "remotePcs.resend": ["0123456789abcdef", "cmd_0123456789abcdef"],
  "remotePcs.discard": ["0123456789abcdef", "cmd_0123456789abcdef"],
  "remotePcs.startRun": ["auto", "C:\\Proiecte\\creator", "gpt-5", "Fix the parser"],
  "userBrowser.createTab": ["ws-1", "tab-1", "about:blank", { x: 10, y: 20, width: 800, height: 600 }, true],
  "userBrowser.navigateTab": ["tab-1", "https://example.com/"],
  "userBrowser.traverseHistory": ["tab-1", "back"],
  "userBrowser.setTabBounds": ["tab-1", { x: 12, y: 24, width: 640, height: 480 }],
  "userBrowser.setTabCutouts": ["tab-1", [{ x: 12, y: 24, width: 256, height: 420, radius: 12 }]],
  "userBrowser.setTabVisibility": ["tab-1", false],
  "userBrowser.closeTab": ["tab-1"],
  "userBrowser.evalScript": ["tab-1", "window.__codevalancheInspector.post({ type: \"ready\" })"],
  "accountAuth.start": ["interactive"],
  "accountAuth.cancel": [],
  "accountAuth.skip": [],
  "accountAuth.getState": [],
  "accountAuth.signOut": [],
  "accountAuth.listAccounts": [],
  "accountAuth.switchAccount": ["acct-2"],
  "updates.getState": [],
  "updates.openStagedInstaller": ["0.1.40"],
  "updates.observeRestart": ["0.1.40", true],
  "updates.installAndRestart": ["0.1.40", "ack-1"],
  "updates.installOnQuit": ["0.1.40", true],
  "pty.plan": [{ workspaceRoot: "C:\\work\\repo" }],
  "pty.start": [{ workspaceRoot: "C:\\work\\repo", cols: 80, rows: 24 }],
  "pty.write": ["sess-1", "echo hello\r"],
  "pty.resize": ["sess-1", 120, 40],
  "pty.interrupt": ["sess-1"],
  "pty.close": ["sess-1"],
  "pty.list": [],
  "pty.replay": ["sess-1", 4096],
}

// The subscriptions and the frame each one is handed to prove the adapter
// passes it through unchanged.
const SUBSCRIPTIONS = {
  onMenuAction: "new-chat",
  "sidecar.onEvent": { status: "healthy" },
  "cliUpdates.onProgress": { cliId: "codex", phase: "download" },
  "power.onEvent": { kind: "suspend" },
  "userBrowser.onUserBrowserEvent": { type: "loadFinished", tabId: "tab-1", url: "https://example.com/" },
  "accountAuth.onState": { signedIn: true },
  "pty.subscribe": { sessionId: "sess-1", chunk: "hi" },
  "hostLoad.onSnapshot": { v: 1, hostName: "pc" },
}

function resolve(root, dotted) {
  return dotted.split(".").reduce((node, key) => (node ? node[key] : undefined), root)
}

function walk(object, prefix = "") {
  const found = []
  for (const [key, value] of Object.entries(object)) {
    if (key === "capabilities" || key === "windowControls") continue
    const dotted = prefix ? `${prefix}.${key}` : key
    if (typeof value === "function") found.push(dotted)
    else if (value && typeof value === "object" && !Array.isArray(value)) {
      found.push(...walk(value, dotted))
    }
  }
  return found
}

// --- capture each method's invoke -----------------------------------------

const methods = {}
for (const [name, args] of Object.entries(ARGUMENTS)) {
  const method = resolve(bridge, name)
  if (typeof method !== "function") {
    methods[name] = { error: "not a function on the bridge" }
    continue
  }
  calls.length = 0
  method(...args)
  if (calls.length !== 1) {
    methods[name] = { error: `expected one invoke, saw ${calls.length}` }
    continue
  }
  methods[name] = { command: calls[0].command, args: calls[0].args ?? null }
}

// --- capture each subscription's channel, unsubscribe and delivery --------

const subscriptions = {}
for (const [name, frame] of Object.entries(SUBSCRIPTIONS)) {
  const method = resolve(bridge, name)
  if (typeof method !== "function") {
    subscriptions[name] = { error: "not a function on the bridge" }
    continue
  }
  listeners.length = 0
  const seen = []
  const off = method((value) => seen.push(value))
  const channel = listeners[0] ? listeners[0].channel : null
  if (listeners[0]) listeners[0].handler({ payload: frame })
  const receivedBeforeInvalidEvent = JSON.stringify(seen)
  if (name === "userBrowser.onUserBrowserEvent" && listeners[0]) {
    listeners[0].handler({ payload: { type: "loadStarted", tabId: "tab-1", url: "file:///C:/Windows" } })
  }
  subscriptions[name] = {
    channel,
    unsubscribeIsFunction: typeof off === "function",
    callbackReceived: JSON.stringify(seen),
    ...(name === "userBrowser.onUserBrowserEvent"
      ? { invalidCallbackReceived: JSON.stringify(seen) !== receivedBeforeInvalidEvent }
      : {}),
  }
}

const capabilities = Object.keys(bridge.capabilities || {}).sort()
const capabilityValues = { ...(bridge.capabilities || {}) }

process.stdout.write(
  JSON.stringify(
    { methodNames: walk(bridge).sort(), methods, subscriptions, capabilities, capabilityValues },
    null,
    2,
  ),
)
