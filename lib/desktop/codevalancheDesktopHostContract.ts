import { readExactSerializableRecord } from "./host-contract/readExactSerializableRecord.ts"

import { CODEVALANCHE_DESKTOP_HOST_ACCOUNT_AUTH_CUTOVER_SCHEMA_IDS } from "./host-contract/codevalancheDesktopHostAccountAuthSchemas.ts"
import { CODEVALANCHE_DESKTOP_HOST_APP_SHELL_CUTOVER_SCHEMA_IDS } from "./host-contract/codevalancheDesktopHostAppShellSchemas.ts"
import { CODEVALANCHE_DESKTOP_HOST_ATTACHMENT_SELECTION_SCHEMA_IDS } from "./host-contract/codevalancheDesktopHostAttachmentSelectionSchemas.ts"
import { CODEVALANCHE_DESKTOP_HOST_CLI_UPDATE_CUTOVER_SCHEMA_IDS } from "./host-contract/codevalancheDesktopHostCliUpdateSchemas.ts"
import { CODEVALANCHE_DESKTOP_MOBILE_BRIDGE_CUTOVER_SCHEMA_IDS } from "./host-contract/codevalancheDesktopHostMobileBridgeSchemas.ts"
import { CODEVALANCHE_DESKTOP_HOST_PLATFORM_CUTOVER_SCHEMA_IDS } from "./host-contract/codevalancheDesktopHostPlatformSchemas.ts"
import { CODEVALANCHE_DESKTOP_HOST_POWER_CUTOVER_SCHEMA_IDS } from "./host-contract/codevalancheDesktopHostPowerSchemas.ts"
import { CODEVALANCHE_DESKTOP_HOST_PTY_CUTOVER_SCHEMA_IDS } from "./host-contract/codevalancheDesktopHostPtySchemas.ts"
import { CODEVALANCHE_DESKTOP_HOST_REMOTE_PCS_SCHEMA_IDS } from "./host-contract/codevalancheDesktopHostRemotePcsSchemas.ts"
import { CODEVALANCHE_DESKTOP_HOST_SECURITY_STATE_CUTOVER_SCHEMA_IDS } from "./host-contract/codevalancheDesktopHostSecurityStateSchemas.ts"
import { CODEVALANCHE_DESKTOP_HOST_UPDATE_CONCRETE_SCHEMA_IDS } from "./host-contract/codevalancheDesktopHostUpdateSchemas.ts"
import { CODEVALANCHE_DESKTOP_HOST_USER_BROWSER_CUTOVER_SCHEMA_IDS } from "./host-contract/codevalancheDesktopHostUserBrowserSchemas.ts"
import { CODEVALANCHE_DESKTOP_HOST_VOICE_SYNTHESIS_SCHEMA_IDS } from "./host-contract/codevalancheDesktopHostVoiceSynthesisSchemas.ts"
import { CODEVALANCHE_DESKTOP_HOST_WORKSPACE_SELECTION_CUTOVER_SCHEMA_IDS } from "./host-contract/codevalancheDesktopHostWorkspaceSelectionSchemas.ts"

export type {
  CodevalancheDesktopHostPowerOpenWindowsSettingsError,
  CodevalancheDesktopHostPowerOpenWindowsSettingsRequest,
  CodevalancheDesktopHostPowerOpenWindowsSettingsResult,
} from "./host-contract/codevalancheDesktopHostPowerSchemas.ts"
export {
  isCodevalancheDesktopHostPowerOpenWindowsSettingsRequest,
  isCodevalancheDesktopHostPowerOpenWindowsSettingsResult,
} from "./host-contract/codevalancheDesktopHostPowerSchemas.ts"

export type CodevalancheDesktopExternalOpenResult = {
  ok?: boolean
  error?: string
}

type CodevalancheDesktopWorkspaceEditor = "cursor" | "vscode" | "windsurf"

export type CodevalancheDesktopWorkspaceEditorOpenRequest = {
  readonly path: string
  readonly editor: CodevalancheDesktopWorkspaceEditor
}

type CodevalancheDesktopWorkspaceEditorOpenError =
  | "unauthorized_sender"
  | "workspace_editor_request_invalid"
  | "workspace_editor_path_invalid"
  | "workspace_editor_open_failed"
  | "workspace_editor_not_installed"

export type CodevalancheDesktopWorkspaceEditorOpenResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: CodevalancheDesktopWorkspaceEditorOpenError }

export type CodevalancheDesktopWorkspaceEditorListResult =
  | { readonly ok: true; readonly editors: readonly CodevalancheDesktopWorkspaceEditor[] }
  | { readonly ok: false; readonly error: "unauthorized_sender" }

type CodevalancheDesktopMenuKeymapModifier = "mod" | "ctrl" | "alt" | "shift"

type CodevalancheDesktopMenuKeymapContext =
  | "composerFocus"
  | "terminalFocus"
  | "sidePanelOpen"
  | "paletteOpen"

type CodevalancheDesktopMenuKeymapChord = {
  readonly modifiers: readonly CodevalancheDesktopMenuKeymapModifier[]
  readonly key: string
}

type CodevalancheDesktopMenuKeymapCondition = {
  readonly context: CodevalancheDesktopMenuKeymapContext
  readonly negated: boolean
}

type CodevalancheDesktopMenuKeymapBinding = {
  readonly chord: CodevalancheDesktopMenuKeymapChord | null
  readonly condition: CodevalancheDesktopMenuKeymapCondition | null
}

type CodevalancheDesktopMenuKeymap = Readonly<Record<
  string,
  CodevalancheDesktopMenuKeymapBinding
>>

export type CodevalancheDesktopMenuKeymapOverrides = Readonly<Record<string, {
  readonly modifiers: readonly string[]
  readonly key: string
} | null>>

export type CodevalancheDesktopMenuKeymapGetResult =
  | { readonly ok: true; readonly keymap: CodevalancheDesktopMenuKeymap }
  | { readonly ok: false; readonly error: "unauthorized_sender" }

export type CodevalancheDesktopMenuKeymapSetRequest = {
  readonly action: "set"
  readonly overrides: CodevalancheDesktopMenuKeymapOverrides
  readonly keymap: CodevalancheDesktopMenuKeymap
}

/**
 * The boot milestones the PAGE knows and the host cannot see from outside it.
 *
 * The host writes its own boot timeline — process start, runtime readiness, the
 * document load — and stops there. These three are the rest of the boot: the
 * session settled, the model selection became runnable, the composer would
 * accept a prompt. An allowlist rather than a string, because the host's own
 * milestone names share the timeline and a page must not be able to write one.
 */
export const CODEVALANCHE_DESKTOP_BOOT_MILESTONE_NAMES = Object.freeze([
  "session.restored",
  "selection.authorized",
  "studio.interactive",
] as const)

export type CodevalancheDesktopBootMilestoneName =
  typeof CODEVALANCHE_DESKTOP_BOOT_MILESTONE_NAMES[number]

/**
 * `extra` is a flat record of bounded scalars or nothing. Flat because a boot
 * milestone is a timing fact and a nested value is how a workspace path or a
 * conversation title would reach a log file that travels in diagnostics.
 */
export type CodevalancheDesktopBootMilestoneDetail =
  Readonly<Record<string, string | number | boolean>>

type CodevalancheDesktopBootMilestoneReportRequest = {
  readonly event: CodevalancheDesktopBootMilestoneName
  readonly extra?: CodevalancheDesktopBootMilestoneDetail | null
}

export type CodevalancheDesktopExternalHost = {
  openExternal(targetUrl: string): Promise<CodevalancheDesktopExternalOpenResult | undefined>
}

export type CodevalancheDesktopHostCapabilityDescriptor = {
  readonly path: string
  readonly kind: "command" | "subscription"
  readonly mutability: "read" | "write" | "external_side_effect" | "interactive_selection" | "event_subscription"
  readonly sender: string
  readonly origin: string
  readonly failure: string
  readonly requestSchema: string
  readonly responseSchema: string
}

const CODEVALANCHE_DESKTOP_HOST_CAPABILITY_DEFINITIONS = [
  ["accountAuth.cancel", "command", "write"],
  ["accountAuth.getState", "command", "read"],
  ["accountAuth.listAccounts", "command", "read"],
  ["accountAuth.onState", "subscription", "event_subscription"],
  ["accountAuth.signOut", "command", "write"],
  ["accountAuth.skip", "command", "write"],
  ["accountAuth.start", "command", "write"],
  ["accountAuth.switchAccount", "command", "write"],
  ["appIcon.get", "command", "read"],
  ["appIcon.set", "command", "write"],
  ["appIcon.setBadge", "command", "write"],
  ["attachmentSelection.pick", "command", "interactive_selection"],
  ["boot.reportMilestone", "command", "write"],
  ["cliUpdates.getState", "command", "read"],
  ["cliUpdates.install", "command", "write"],
  ["cliUpdates.onProgress", "subscription", "event_subscription"],
  ["cliUpdates.update", "command", "write"],
  ["computerUsePip", "command", "external_side_effect"],
  ["createWorkspaceFolder", "command", "write"],
  ["getBuildInfo", "command", "read"],
  // PC resources (18 Dec 2026): a watch lease the page renews, a one-off read, and the snapshot event.
  ["hostLoad.onSnapshot", "subscription", "event_subscription"],
  ["hostLoad.snapshot", "command", "read"],
  ["hostLoad.unwatch", "command", "write"],
  ["hostLoad.watch", "command", "write"],
  ["listWorkspaceEditors", "command", "read"],
  ["menuKeymap.get", "command", "read"],
  ["menuKeymap.set", "command", "write"],
  ["mobileBridge.approveDevice", "command", "write"],
  ["mobileBridge.disable", "command", "write"],
  ["mobileBridge.enable", "command", "write"],
  ["mobileBridge.getState", "command", "read"],
  ["mobileBridge.listDevices", "command", "read"],
  ["mobileBridge.openPairing", "command", "write"],
  ["mobileBridge.readAudit", "command", "read"],
  ["mobileBridge.renameDevice", "command", "write"],
  ["mobileBridge.revokeAllDevices", "command", "write"],
  ["mobileBridge.revokeDevice", "command", "write"],
  ["notifications.publish", "command", "external_side_effect"],
  ["onMenuAction", "subscription", "event_subscription"],
  ["openExternal", "command", "external_side_effect"],
  ["openWorkspaceInEditor", "command", "external_side_effect"],
  ["pickGithubImportFolder", "command", "interactive_selection"],
  ["pickWorkspaceFolder", "command", "interactive_selection"],
  ["power.getStatus", "command", "read"],
  ["power.onEvent", "subscription", "event_subscription"],
  ["power.openWindowsPowerSettings", "command", "external_side_effect"],
  ["power.publishActivity", "command", "write"],
  ["pty.close", "command", "write"],
  ["pty.interrupt", "command", "write"],
  ["pty.list", "command", "read"],
  ["pty.plan", "command", "read"],
  ["pty.replay", "command", "read"],
  ["pty.resize", "command", "write"],
  ["pty.start", "command", "write"],
  ["pty.subscribe", "subscription", "event_subscription"],
  ["pty.write", "command", "write"],
  ["remotePcs.answerApproval", "command", "write"],
  ["remotePcs.answerQuestion", "command", "write"],
  ["remotePcs.check", "command", "read"],
  ["remotePcs.connect", "command", "write"],
  ["remotePcs.discard", "command", "write"],
  ["remotePcs.followRun", "command", "read"],
  ["remotePcs.forget", "command", "write"],
  ["remotePcs.list", "command", "read"],
  ["remotePcs.pendingCommands", "command", "read"],
  ["remotePcs.readConversations", "command", "read"],
  ["remotePcs.rename", "command", "write"],
  ["remotePcs.resend", "command", "write"],
  ["remotePcs.send", "command", "write"],
  ["remotePcs.startRun", "command", "write"],
  ["remotePcs.stop", "command", "write"],
  ["revealWorkspace", "command", "external_side_effect"],
  ["safeReset.apply", "command", "write"],
  ["safeReset.preview", "command", "read"],
  ["secrets.connectionActivate", "command", "write"],
  ["secrets.connectionCreate", "command", "write"],
  ["secrets.connectionDelete", "command", "write"],
  ["secrets.connectionDiscard", "command", "write"],
  ["secrets.connectionPrepare", "command", "write"],
  ["secrets.connectionsList", "command", "read"],
  ["secrets.delete", "command", "write"],
  ["secrets.list", "command", "read"],
  ["secrets.set", "command", "write"],
  ["sidecar.getState", "command", "read"],
  ["sidecar.onEvent", "subscription", "event_subscription"],
  ["updates.getState", "command", "read"],
  ["updates.installAndRestart", "command", "external_side_effect"],
  ["updates.installOnQuit", "command", "external_side_effect"],
  ["updates.observeRestart", "command", "read"],
  ["updates.onEvent", "subscription", "event_subscription"],
  ["updates.openStagedInstaller", "command", "external_side_effect"],
  ["userBrowser.agent", "command", "write"],
  ["userBrowser.closeTab", "command", "write"],
  ["userBrowser.createTab", "command", "write"],
  ["userBrowser.evalScript", "command", "write"],
  ["userBrowser.navigateTab", "command", "write"],
  ["userBrowser.onUserBrowserEvent", "subscription", "event_subscription"],
  ["userBrowser.setTabBounds", "command", "write"],
  ["userBrowser.setTabVisibility", "command", "write"],
  ["userBrowser.traverseHistory", "command", "write"],
  ["voiceSynthesis.listVoices", "command", "read"],
  ["voiceSynthesis.speak", "command", "read"],
  ["windowMaterial.set", "command", "write"],
] as const

type CodevalancheDesktopHostCapabilityPath = typeof CODEVALANCHE_DESKTOP_HOST_CAPABILITY_DEFINITIONS[number][0]

/**
 * The schemas this file owns outright. Everything else is characterized in
 * `./host-contract/*`, and the map below is what pulls those into the central
 * descriptor list instead of leaving them banked in modules nobody consults.
 */
const CODEVALANCHE_DESKTOP_HOST_CENTRAL_SCHEMA_IDS = Object.freeze({
  // PC resources (18 Dec 2026): shapes in lib/desktop/codevalancheHostLoad.ts.
  "hostLoad.onSnapshot": Object.freeze([
    "CodevalancheDesktopHostLoadSubscriptionRequest",
    "CodevalancheDesktopHostLoadSnapshotResult",
  ]),
  "hostLoad.snapshot": Object.freeze([
    "CodevalancheDesktopHostLoadSnapshotReadRequest",
    "CodevalancheDesktopHostLoadSnapshotResult",
  ]),
  "hostLoad.unwatch": Object.freeze([
    "CodevalancheDesktopHostLoadUnwatchRequest",
    "CodevalancheDesktopHostLoadUnwatchResult",
  ]),
  "hostLoad.watch": Object.freeze([
    "CodevalancheDesktopHostLoadWatchRequest",
    "CodevalancheDesktopHostLoadWatchResult",
  ]),
  "appIcon.setBadge": Object.freeze(["CodevalancheDesktopAppIconBadgeRequest", "CodevalancheDesktopAppIconBadgeResult"]),
  "boot.reportMilestone": Object.freeze([
    "CodevalancheDesktopBootMilestoneReportRequest",
    "CodevalancheDesktopBootMilestoneReportResult",
  ]),
  "appIcon.get": Object.freeze([
    "CodevalancheDesktopAppIconGetRequest",
    "CodevalancheDesktopAppIconGetResult",
  ]),
  listWorkspaceEditors: Object.freeze([
    "CodevalancheDesktopWorkspaceEditorListRequest",
    "CodevalancheDesktopWorkspaceEditorListResult",
  ]),
  "menuKeymap.get": Object.freeze([
    "CodevalancheDesktopMenuKeymapGetRequest",
    "CodevalancheDesktopMenuKeymapGetResult",
  ]),
  "menuKeymap.set": Object.freeze([
    "CodevalancheDesktopMenuKeymapSetRequest",
    "CodevalancheDesktopMenuKeymapSetResult",
  ]),
  openExternal: Object.freeze([
    "CodevalancheDesktopExternalOpenRequest",
    "CodevalancheDesktopExternalOpenResult",
  ]),
  openWorkspaceInEditor: Object.freeze([
    "CodevalancheDesktopWorkspaceEditorOpenRequest",
    "CodevalancheDesktopWorkspaceEditorOpenResult",
  ]),
  revealWorkspace: Object.freeze([
    "CodevalancheDesktopWorkspaceRevealRequest",
    "CodevalancheDesktopWorkspaceRevealResult",
  ]),
})

/**
 * Which module characterized each group.
 *
 * This replaces the old `CODEVALANCHE_DESKTOP_HOST_BANKED_SCHEMA_PATHS`, whose
 * whole meaning was "characterized somewhere else and still symbolic here".
 * Nothing is banked any more: every path below is integrated, and this list is
 * now a provenance map — where to go to read the observation behind a schema.
 */
export const CODEVALANCHE_DESKTOP_HOST_SCHEMA_SOURCE_MODULES = Object.freeze({
  accountAuth: "./host-contract/codevalancheDesktopHostAccountAuthSchemas.ts",
  appShell: "./host-contract/codevalancheDesktopHostAppShellSchemas.ts",
  attachmentSelection: "./host-contract/codevalancheDesktopHostAttachmentSelectionSchemas.ts",
  central: "./codevalancheDesktopHostContract.ts",
  cliUpdate: "./host-contract/codevalancheDesktopHostCliUpdateSchemas.ts",
  mobileBridge: "./host-contract/codevalancheDesktopHostMobileBridgeSchemas.ts",
  platform: "./host-contract/codevalancheDesktopHostPlatformSchemas.ts",
  power: "./host-contract/codevalancheDesktopHostPowerSchemas.ts",
  pty: "./host-contract/codevalancheDesktopHostPtySchemas.ts",
  remotePcs: "./host-contract/codevalancheDesktopHostRemotePcsSchemas.ts",
  securityState: "./host-contract/codevalancheDesktopHostSecurityStateSchemas.ts",
  update: "./host-contract/codevalancheDesktopHostUpdateSchemas.ts",
  userBrowser: "./host-contract/codevalancheDesktopHostUserBrowserSchemas.ts",
  voiceSynthesis: "./host-contract/codevalancheDesktopHostVoiceSynthesisSchemas.ts",
  workspaceSelection: "./host-contract/codevalancheDesktopHostWorkspaceSelectionSchemas.ts",
})

type CodevalancheDesktopHostSchemaSource =
  keyof typeof CODEVALANCHE_DESKTOP_HOST_SCHEMA_SOURCE_MODULES

const CODEVALANCHE_DESKTOP_HOST_SCHEMA_SOURCES: readonly (readonly [
  CodevalancheDesktopHostSchemaSource,
  Readonly<Record<string, readonly string[]>>,
])[] = Object.freeze([
  ["accountAuth", CODEVALANCHE_DESKTOP_HOST_ACCOUNT_AUTH_CUTOVER_SCHEMA_IDS],
  ["appShell", CODEVALANCHE_DESKTOP_HOST_APP_SHELL_CUTOVER_SCHEMA_IDS],
  ["attachmentSelection", CODEVALANCHE_DESKTOP_HOST_ATTACHMENT_SELECTION_SCHEMA_IDS],
  ["central", CODEVALANCHE_DESKTOP_HOST_CENTRAL_SCHEMA_IDS],
  ["cliUpdate", CODEVALANCHE_DESKTOP_HOST_CLI_UPDATE_CUTOVER_SCHEMA_IDS],
  ["mobileBridge", CODEVALANCHE_DESKTOP_MOBILE_BRIDGE_CUTOVER_SCHEMA_IDS],
  ["platform", CODEVALANCHE_DESKTOP_HOST_PLATFORM_CUTOVER_SCHEMA_IDS],
  ["power", CODEVALANCHE_DESKTOP_HOST_POWER_CUTOVER_SCHEMA_IDS],
  ["pty", CODEVALANCHE_DESKTOP_HOST_PTY_CUTOVER_SCHEMA_IDS],
  ["remotePcs", CODEVALANCHE_DESKTOP_HOST_REMOTE_PCS_SCHEMA_IDS],
  ["securityState", CODEVALANCHE_DESKTOP_HOST_SECURITY_STATE_CUTOVER_SCHEMA_IDS],
  ["update", CODEVALANCHE_DESKTOP_HOST_UPDATE_CONCRETE_SCHEMA_IDS],
  ["userBrowser", CODEVALANCHE_DESKTOP_HOST_USER_BROWSER_CUTOVER_SCHEMA_IDS],
  ["voiceSynthesis", CODEVALANCHE_DESKTOP_HOST_VOICE_SYNTHESIS_SCHEMA_IDS],
  ["workspaceSelection", CODEVALANCHE_DESKTOP_HOST_WORKSPACE_SELECTION_CUTOVER_SCHEMA_IDS],
] as const)

export type CodevalancheDesktopHostSchemaIntegrationEntry = {
  readonly path: string
  readonly source: CodevalancheDesktopHostSchemaSource
  readonly requestSchema: string
  readonly responseSchema: string
}

/**
 * Every integrated schema, ordered by path so it lines up with the descriptor
 * list the census pins. Built from the source maps rather than restated here:
 * a group whose module and this manifest disagreed would be exactly the drift
 * the census exists to catch, and there is now no second copy to drift.
 */
export const CODEVALANCHE_DESKTOP_HOST_SCHEMA_INTEGRATION_MANIFEST:
  readonly CodevalancheDesktopHostSchemaIntegrationEntry[] = Object.freeze(
    CODEVALANCHE_DESKTOP_HOST_SCHEMA_SOURCES
      .flatMap(([source, schemaIds]) => Object.entries(schemaIds).map(([path, ids]) => Object.freeze({
        path,
        source,
        requestSchema: ids[0],
        responseSchema: ids[1],
      })))
      .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)),
  )

const CODEVALANCHE_DESKTOP_HOST_CONCRETE_SCHEMA_IDS: Readonly<Partial<Record<
  CodevalancheDesktopHostCapabilityPath,
  readonly [requestSchema: string, responseSchema: string]
>>> = Object.freeze(Object.fromEntries(
  CODEVALANCHE_DESKTOP_HOST_SCHEMA_INTEGRATION_MANIFEST.map((entry) => [
    entry.path,
    Object.freeze([entry.requestSchema, entry.responseSchema]),
  ]),
))

export const CODEVALANCHE_DESKTOP_HOST_CAPABILITIES: readonly CodevalancheDesktopHostCapabilityDescriptor[] =
  Object.freeze(CODEVALANCHE_DESKTOP_HOST_CAPABILITY_DEFINITIONS.map(([path, kind, mutability]) => {
    const concreteSchemas = CODEVALANCHE_DESKTOP_HOST_CONCRETE_SCHEMA_IDS[path]
    return Object.freeze({
      path,
      kind,
      mutability,
      sender: "main_studio_webview",
      origin: "authenticated_loopback_studio",
      failure: path === "windowMaterial.set"
        ? "fire_and_forget"
        : kind === "subscription"
          ? "callback_validation_or_unsubscribe"
          : "typed_result_or_transport_rejection",
      requestSchema: concreteSchemas?.[0] ?? `symbolic:${path}.request@1`,
      responseSchema: concreteSchemas?.[1] ?? `symbolic:${path}.response@1`,
    })
  }))

function readSerializableRecordEntries(value: unknown): readonly (readonly [string, unknown])[] | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const keys = Reflect.ownKeys(value)
    if (keys.some((key) => typeof key !== "string")) return null
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const entries: Array<readonly [string, unknown]> = []
    for (const key of keys) {
      if (typeof key !== "string") return null
      const descriptor = descriptors[key]
      if (!descriptor || descriptor.enumerable !== true || !("value" in descriptor)) return null
      entries.push([key, descriptor.value])
    }
    return entries
  } catch {
    return null
  }
}

function isExactSerializableArray(
  value: unknown,
  acceptsEntry: (entry: unknown) => boolean,
): value is readonly unknown[] {
  if (!Array.isArray(value)) return false
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) return false
    const keys = Reflect.ownKeys(value)
    if (
      keys.length !== value.length + 1
      || keys[value.length] !== "length"
      || keys.slice(0, -1).some((key, index) => key !== String(index))
    ) return false
    const descriptors = Object.getOwnPropertyDescriptors(value)
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = descriptors[String(index)]
      if (
        !descriptor
        || descriptor.enumerable !== true
        || !("value" in descriptor)
        || !acceptsEntry(descriptor.value)
      ) return false
    }
    return true
  } catch {
    return false
  }
}

const CODEVALANCHE_DESKTOP_MENU_KEYMAP_MODIFIER_ORDER = [
  "mod",
  "ctrl",
  "alt",
  "shift",
] as const

const CODEVALANCHE_DESKTOP_MENU_KEYMAP_MODIFIERS: ReadonlySet<string> = new Set(
  CODEVALANCHE_DESKTOP_MENU_KEYMAP_MODIFIER_ORDER,
)

const CODEVALANCHE_DESKTOP_MENU_KEYMAP_CONTEXTS: ReadonlySet<string> = new Set([
  "composerFocus",
  "terminalFocus",
  "sidePanelOpen",
  "paletteOpen",
])

const CODEVALANCHE_DESKTOP_MENU_KEYMAP_NAMED_KEYS: ReadonlySet<string> = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Escape",
  "Enter",
  "Space",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Backspace",
  "Delete",
  "Insert",
])

const CODEVALANCHE_DESKTOP_MENU_KEYMAP_FUNCTION_KEY_PATTERN = /^F([1-9]|1\d|2[0-4])$/
const CODEVALANCHE_DESKTOP_MENU_KEYMAP_ROW_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/

function isCodevalancheDesktopMenuKeymapChord(value: unknown): value is CodevalancheDesktopMenuKeymapChord {
  const record = readExactSerializableRecord(value, ["modifiers", "key"])
  return typeof record?.key === "string"
    && isExactSerializableArray(
      record.modifiers,
      (modifier) => typeof modifier === "string" && CODEVALANCHE_DESKTOP_MENU_KEYMAP_MODIFIERS.has(modifier),
    )
}

function isCodevalancheDesktopMenuKeymapCondition(
  value: unknown,
): value is CodevalancheDesktopMenuKeymapCondition {
  const record = readExactSerializableRecord(value, ["context", "negated"])
  return typeof record?.context === "string"
    && CODEVALANCHE_DESKTOP_MENU_KEYMAP_CONTEXTS.has(record.context)
    && typeof record.negated === "boolean"
}

function isCodevalancheDesktopMenuKeymapBinding(value: unknown): value is CodevalancheDesktopMenuKeymapBinding {
  const record = readExactSerializableRecord(value, ["chord", "condition"])
  if (!record) return false
  return (record.chord === null || isCodevalancheDesktopMenuKeymapChord(record.chord))
    && (record.condition === null || isCodevalancheDesktopMenuKeymapCondition(record.condition))
}

function isCanonicalCodevalancheDesktopMenuKeymapChord(value: unknown): value is CodevalancheDesktopMenuKeymapChord {
  if (!isCodevalancheDesktopMenuKeymapChord(value)) return false
  const modifiers = value.modifiers
  const canonicalModifiers = CODEVALANCHE_DESKTOP_MENU_KEYMAP_MODIFIER_ORDER.filter((modifier) =>
    Array.prototype.includes.call(modifiers, modifier))
  if (
    modifiers.length !== canonicalModifiers.length
    || modifiers.some((modifier, index) => modifier !== canonicalModifiers[index])
  ) return false
  const functionKey = CODEVALANCHE_DESKTOP_MENU_KEYMAP_FUNCTION_KEY_PATTERN.test(value.key)
  const canonicalKey = CODEVALANCHE_DESKTOP_MENU_KEYMAP_NAMED_KEYS.has(value.key)
    || functionKey
    || (value.key.length === 1 && value.key === value.key.toUpperCase())
  return canonicalKey && (modifiers.length > 0 || functionKey)
}

function isCanonicalCodevalancheDesktopMenuKeymapBinding(
  value: unknown,
): value is CodevalancheDesktopMenuKeymapBinding {
  const record = readExactSerializableRecord(value, ["chord", "condition"])
  if (!record) return false
  return (record.chord === null || isCanonicalCodevalancheDesktopMenuKeymapChord(record.chord))
    && (record.condition === null || isCodevalancheDesktopMenuKeymapCondition(record.condition))
}

function isCodevalancheDesktopMenuKeymap(value: unknown): value is CodevalancheDesktopMenuKeymap {
  const entries = readSerializableRecordEntries(value)
  return Boolean(entries) && entries!.every(([, binding]) => isCodevalancheDesktopMenuKeymapBinding(binding))
}

function isCanonicalCodevalancheDesktopMenuKeymap(value: unknown): value is CodevalancheDesktopMenuKeymap {
  const entries = readSerializableRecordEntries(value)
  return Boolean(entries)
    && entries!.length <= 128
    && entries!.every(([rowId, binding]) =>
      CODEVALANCHE_DESKTOP_MENU_KEYMAP_ROW_ID_PATTERN.test(rowId)
      && isCanonicalCodevalancheDesktopMenuKeymapBinding(binding))
}

function isCodevalancheDesktopMenuKeymapOverrides(
  value: unknown,
): value is CodevalancheDesktopMenuKeymapOverrides {
  const entries = readSerializableRecordEntries(value)
  return Boolean(entries) && entries!.every(([, override]) => {
    if (override === null) return true
    const record = readExactSerializableRecord(override, ["modifiers", "key"])
    return typeof record?.key === "string"
      && isExactSerializableArray(record.modifiers, (modifier) => typeof modifier === "string")
  })
}

function isCodevalancheDesktopUnauthorizedSenderResult(value: unknown): boolean {
  const record = readExactSerializableRecord(value, ["ok", "error"])
  return record?.ok === false && record.error === "unauthorized_sender"
}

/** The bound the host enforces on a renderer-supplied detail string. */
const CODEVALANCHE_DESKTOP_BOOT_MILESTONE_DETAIL_STRING_LIMIT = 120
/** The bound the host enforces on the number of detail keys. */
const CODEVALANCHE_DESKTOP_BOOT_MILESTONE_DETAIL_KEY_LIMIT = 8
/** The detail keys the host writes itself; a request may not name one. */
const CODEVALANCHE_DESKTOP_BOOT_MILESTONE_RESERVED_DETAIL_KEYS: ReadonlySet<string> =
  new Set(["schema", "event", "utc", "elapsedMs", "outcome"])

function isCodevalancheDesktopBootMilestoneDetail(
  value: unknown,
): value is CodevalancheDesktopBootMilestoneDetail {
  const entries = readSerializableRecordEntries(value)
  if (entries === null) return false
  if (entries.length > CODEVALANCHE_DESKTOP_BOOT_MILESTONE_DETAIL_KEY_LIMIT) return false
  return entries.every(([key, entry]) => key !== ""
    && !CODEVALANCHE_DESKTOP_BOOT_MILESTONE_RESERVED_DETAIL_KEYS.has(key)
    && (typeof entry === "boolean"
      || (typeof entry === "number" && Number.isFinite(entry))
      || (typeof entry === "string"
        && [...entry].length <= CODEVALANCHE_DESKTOP_BOOT_MILESTONE_DETAIL_STRING_LIMIT)))
}

export function isCodevalancheDesktopBootMilestoneReportRequest(
  value: unknown,
): value is CodevalancheDesktopBootMilestoneReportRequest {
  const withDetail = readExactSerializableRecord(value, ["event", "extra"])
  if (withDetail !== null) {
    return (CODEVALANCHE_DESKTOP_BOOT_MILESTONE_NAMES as readonly string[])
      .includes(withDetail.event as string)
      && (withDetail.extra === null
        || withDetail.extra === undefined
        || isCodevalancheDesktopBootMilestoneDetail(withDetail.extra))
  }
  const bare = readExactSerializableRecord(value, ["event"])
  return bare !== null
    && (CODEVALANCHE_DESKTOP_BOOT_MILESTONE_NAMES as readonly string[]).includes(bare.event as string)
}

export function isCodevalancheDesktopMenuKeymapGetResult(
  value: unknown,
): value is CodevalancheDesktopMenuKeymapGetResult {
  if (isCodevalancheDesktopUnauthorizedSenderResult(value)) return true
  const record = readExactSerializableRecord(value, ["ok", "keymap"])
  return record?.ok === true && isCanonicalCodevalancheDesktopMenuKeymap(record.keymap)
}

export function isCodevalancheDesktopMenuKeymapSetRequest(
  value: unknown,
): value is CodevalancheDesktopMenuKeymapSetRequest {
  const record = readExactSerializableRecord(value, ["action", "overrides", "keymap"])
  return record?.action === "set"
    && isCodevalancheDesktopMenuKeymapOverrides(record.overrides)
    && isCodevalancheDesktopMenuKeymap(record.keymap)
}

const CODEVALANCHE_DESKTOP_WORKSPACE_EDITOR_OPEN_ERRORS: ReadonlySet<string> = new Set([
  "unauthorized_sender",
  "workspace_editor_request_invalid",
  "workspace_editor_path_invalid",
  "workspace_editor_open_failed",
  "workspace_editor_not_installed",
])

export function isCodevalancheDesktopWorkspaceEditorOpenRequest(
  value: unknown,
): value is CodevalancheDesktopWorkspaceEditorOpenRequest {
  const record = readExactSerializableRecord(value, ["path", "editor"])
  return Boolean(record)
    && typeof record?.path === "string"
    && (record.editor === "cursor" || record.editor === "vscode" || record.editor === "windsurf")
}

export function isCodevalancheDesktopWorkspaceEditorOpenResult(
  value: unknown,
): value is CodevalancheDesktopWorkspaceEditorOpenResult {
  const success = readExactSerializableRecord(value, ["ok"])
  if (success?.ok === true) return true
  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false
    && typeof failure.error === "string"
    && CODEVALANCHE_DESKTOP_WORKSPACE_EDITOR_OPEN_ERRORS.has(failure.error)
}

export function isCodevalancheDesktopWorkspaceEditorListResult(
  value: unknown,
): value is CodevalancheDesktopWorkspaceEditorListResult {
  const success = readExactSerializableRecord(value, ["ok", "editors"])
  if (success?.ok === true) {
    return Array.isArray(success.editors)
      && success.editors.every((editor) => editor === "cursor" || editor === "vscode" || editor === "windsurf")
  }
  const failure = readExactSerializableRecord(value, ["ok", "error"])
  return failure?.ok === false && failure.error === "unauthorized_sender"
}

export function resolveCodevalancheDesktopExternalHost(
  globalLike: unknown,
): CodevalancheDesktopExternalHost | null {
  if (!globalLike || typeof globalLike !== "object") return null
  const candidate = (globalLike as { codevalancheDesktop?: unknown }).codevalancheDesktop
  if (!candidate || typeof candidate !== "object") return null
  if (typeof (candidate as { openExternal?: unknown }).openExternal !== "function") return null
  return candidate as CodevalancheDesktopExternalHost
}

export async function openCodevalancheDesktopExternalWithBrowserFallback(
  host: CodevalancheDesktopExternalHost | null,
  targetUrl: string,
  openWindow: (url: string, target: string, features: string) => unknown,
): Promise<void> {
  if (host) {
    const result = await host.openExternal(targetUrl).catch(() => null)
    if (result?.ok !== false) return
  }
  openWindow(targetUrl, "_blank", "noopener,noreferrer")
}

export type CodevalancheDesktopAppIconBadgeRequest = { readonly count: number }
export type CodevalancheDesktopAppIconBadgeResult = { readonly ok: true; readonly count: number; readonly applied: true } | { readonly ok: false; readonly error: string }
