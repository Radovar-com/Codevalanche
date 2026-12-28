import type { DesktopHostArgs } from "../generated/contracts/desktop-host/index.ts"
import {
  RENDERER_BOOT_MILESTONES,
  BOOT_MILESTONE_MAX_DETAIL_KEYS,
  BOOT_MILESTONE_MAX_DETAIL_STRING,
  BOOT_MILESTONE_RESERVED_DETAIL_KEYS,
} from "../generated/contracts/wire-constants/wire-constants.ts"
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

type NativeExternalOpen = import("../generated/contracts/desktop-host/index.ts").DesktopHostResult<"open_external">
// Older bridges may acknowledge the request without echoing the normalized URL.
type CodevalancheDesktopExternalOpenReply =
  | Partial<Extract<NativeExternalOpen, { ok: true }>>
  | Partial<Extract<NativeExternalOpen, { ok: false }>>


export type CodevalancheDesktopMenuKeymapOverrides = Readonly<Record<string, {
  readonly modifiers: readonly string[]
  readonly key: string
} | null>>

/**
 * The boot milestones the PAGE knows and the host cannot see from outside it.
 *
 * The host writes its own boot timeline — process start, runtime readiness, the
 * document load — and stops there. These three are the rest of the boot: the
 * session settled, the model selection became runnable, the composer would
 * accept a prompt. An allowlist rather than a string, because the host's own
 * milestone names share the timeline and a page must not be able to write one.
 */
export type CodevalancheDesktopBootMilestoneName = typeof RENDERER_BOOT_MILESTONES[number]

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
  openExternal(targetUrl: string): Promise<CodevalancheDesktopExternalOpenReply | undefined>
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
  ["updates.openStagedInstaller", "command", "external_side_effect"],
  ["userBrowser.agent", "command", "write"],
  ["userBrowser.closeTab", "command", "write"],
  ["userBrowser.createTab", "command", "write"],
  ["userBrowser.evalScript", "command", "write"],
  ["userBrowser.navigateTab", "command", "write"],
  ["userBrowser.onUserBrowserEvent", "subscription", "event_subscription"],
  ["userBrowser.setTabBounds", "command", "write"],
  ["userBrowser.setTabCutouts", "command", "write"],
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
    "CodevalancheDesktopExternalOpenReply",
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

function readBootDetail(value: unknown): CodevalancheDesktopBootMilestoneDetail | null {
  const entries = readSerializableRecordEntries(value)
  if (!entries || entries.length > BOOT_MILESTONE_MAX_DETAIL_KEYS) return null
  const scalars: [string, string | number | boolean][] = []
  for (const [key, entry] of entries) {
    if (!key || /[\uD800-\uDFFF]/u.test(key)
      || (BOOT_MILESTONE_RESERVED_DETAIL_KEYS as readonly string[]).includes(key)) return null
    if (typeof entry === "string") {
      let count = 0
      for (const scalar of entry) {
        if (++count > BOOT_MILESTONE_MAX_DETAIL_STRING || /[\uD800-\uDFFF]/u.test(scalar)) return null
      }
    } else if (typeof entry !== "boolean" && !(typeof entry === "number" && Number.isFinite(entry))) {
      return null
    }
    scalars.push([key, entry])
  }
  return Object.fromEntries(scalars)
}

// Send the validated snapshot. Do not read renderer properties a second time.
export function readCodevalancheDesktopBootMilestoneRequest(
  value: unknown,
): DesktopHostArgs<"boot_report_milestone"> | null {
  try {
    const row = readExactSerializableRecord(value, ["event", "extra"])
      ?? readExactSerializableRecord(value, ["event"])
    if (!row) return null
    const event = RENDERER_BOOT_MILESTONES.find(name => name === row.event)
    if (!event) return null
    if (!("extra" in row) || row.extra === undefined || row.extra === null) return { event, extra: null }
    const extra = readBootDetail(row.extra)
    return extra === null ? null : { event, extra }
  } catch {
    return null
  }
}

export function isCodevalancheDesktopBootMilestoneReportRequest(
  value: unknown,
): value is CodevalancheDesktopBootMilestoneReportRequest {
  return readCodevalancheDesktopBootMilestoneRequest(value) !== null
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
