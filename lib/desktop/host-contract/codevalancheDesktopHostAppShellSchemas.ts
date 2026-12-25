import { readExactSerializableRecordOrNull as readExactSerializableRecord } from "./readExactSerializableRecord.ts"

/**
 * Codevalanche DesktopHost — concrete schemas for the two app-shell methods
 * that belonged to no other group: `notifications.publish` and `onMenuAction`.
 *
 * Observed, not inferred:
 *
 *   - the retired Electron `codevalanche-desktop-host-api.cjs` — `notifications.publish`
 *     forwards one request object; `onMenuAction` subscribes to the menu channel
 *     and only ever hands the callback a STRING (the preload drops anything else);
 *   - the retired Electron `activity-notifications.cjs` (ported to
 *     the Tauri shell's commands/authorities/app_shell.rs) — the handler:
 *     `normalizeCodevalancheDesktopActivityNotificationRequest` states the accepted
 *     field set and its bounds, and `publish()` returns every answer envelope;
 *   - `lib/desktop/codevalancheDesktopNotificationsClient.ts` — the renderer caller,
 *     which sends exactly those fields and reads back `ok` and `playSound`;
 *   - the retired Electron `application-menu.cjs` (ported to
 *     the Tauri shell's menu/mod.rs) — every `sendMenuAction(...)` literal,
 *     which is the entire producer vocabulary;
 *   - `app/studio/_components/CodevalancheStudioShell.tsx` — the consumer switch.
 *
 * Renderer-safe: types, constants and pure predicates only.
 */

type CodevalancheDesktopHostNotificationEvent = "approval" | "question" | "finished" | "failure"

export type CodevalancheDesktopHostNotificationPublishRequest = {
  readonly event: CodevalancheDesktopHostNotificationEvent
  readonly eventId: string
  readonly providerTaskId: string
  readonly workspaceId: string
  readonly conversationId: string
  readonly workspaceName: string
  readonly approvalId?: string
}

type CodevalancheDesktopHostNotificationPublishError =
  | "unauthorized_sender"
  | "activity_notification_request_invalid"
  | "activity_notification_authority_unavailable"
  | "notification_settings_unavailable"
  | "notification_state_unavailable"
  | "notification_state_write_failed"
  | "native_notification_unavailable"
  | "native_notification_delivery_failed"
  | "phone_notification_delivery_failed"

export type CodevalancheDesktopHostNotificationPublishResult =
  | {
      readonly ok: true
      /**
       * Audit N4: handed to the OS notification service, not shown. The Tauri
       * notification plugin (2.4.0) shows in a background task and drops the
       * OS result, so a toast the OS refuses still reads `true` here. Nothing
       * in the Studio acts on this field; read `ok` and `playSound`.
       */
      readonly delivered: boolean
      readonly deduplicated: boolean
      readonly muted: boolean
      readonly playSound: boolean
      readonly href: string
    }
  | { readonly ok: false; readonly error: CodevalancheDesktopHostNotificationPublishError }
  | {
      readonly ok: false
      readonly error: CodevalancheDesktopHostNotificationPublishError
      readonly playSound: false
      readonly href: string
    }

/**
 * Every action `application-menu.cjs` dispatches through `sendMenuAction`.
 *
 * `check-for-updates` is listed last and separately on purpose: the Studio
 * consumer switch handles it, but the shipped template currently routes
 * "Check for Updates" through a main-process action instead of the channel. It
 * is part of the vocabulary the surface accepts, not a shape anyone inferred.
 */
export const CODEVALANCHE_DESKTOP_HOST_MENU_ACTIONS = Object.freeze([
  "new-chat",
  "open-folder",
  "settings",
  "toggle-sidebar",
  "toggle-terminal",
  "open-terminal",
  "toggle-file-tree",
  "open-browser-tab",
  "reload-browser-page",
  "toggle-side-panel",
  "find",
  "previous-chat",
  "next-chat",
  "back",
  "forward",
  "provide-feedback",
  "check-for-updates",
] as const)

export type CodevalancheDesktopHostMenuAction =
  typeof CODEVALANCHE_DESKTOP_HOST_MENU_ACTIONS[number]

export type CodevalancheDesktopHostMenuActionSubscribeRequest = undefined

/** `normalizeBoundedNotificationIdentity` bounds in activity-notifications.cjs. */
const MAX_EVENT_IDENTITY_LENGTH = 240
const MAX_WORKSPACE_IDENTITY_LENGTH = 160
/** `normalizeWorkspaceName` slices to 80; the request itself is bounded here. */
const MAX_WORKSPACE_NAME_REQUEST_LENGTH = 256
const MAX_HREF_LENGTH = 2_048

const NOTIFICATION_EVENTS: ReadonlySet<string> = new Set(["approval", "question", "finished", "failure"])
const NOTIFICATION_ERRORS: ReadonlySet<string> = new Set([
  "unauthorized_sender",
  "activity_notification_request_invalid",
  "activity_notification_authority_unavailable",
  "notification_settings_unavailable",
  "notification_state_unavailable",
  "notification_state_write_failed",
  "native_notification_unavailable",
  "native_notification_delivery_failed",
  "phone_notification_delivery_failed",
])
const MENU_ACTIONS: ReadonlySet<string> = new Set(CODEVALANCHE_DESKTOP_HOST_MENU_ACTIONS)

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u

/**
 * The producer trims before it validates. The contract requires the trimmed
 * form directly: an identity that only becomes valid after the host edits it is
 * an identity the caller did not actually send.
 */
function isTrimmedIdentity(value: unknown, maximumLength: number): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= maximumLength
    && value.trim() === value
    && !CONTROL_CHARACTERS.test(value)
}

function isWorkspaceNameField(value: unknown): value is string {
  return typeof value === "string"
    && value.length <= MAX_WORKSPACE_NAME_REQUEST_LENGTH
    && !CONTROL_CHARACTERS.test(value)
}

/**
 * The href the host builds: `/studio?workspaceId=…&conversationId=…`, always
 * exactly those two parameters and always in that order.
 */
function isStudioHref(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_HREF_LENGTH) return false
  if (!value.startsWith("/studio?")) return false
  const query = value.slice("/studio?".length)
  const parameters = query.split("&")
  if (parameters.length !== 2) return false
  if (!parameters[0].startsWith("workspaceId=")) return false
  if (!parameters[1].startsWith("conversationId=")) return false
  try {
    const search = new URLSearchParams(query)
    const workspaceId = search.get("workspaceId")
    const conversationId = search.get("conversationId")
    return isTrimmedIdentity(workspaceId, MAX_WORKSPACE_IDENTITY_LENGTH)
      && isTrimmedIdentity(conversationId, MAX_WORKSPACE_IDENTITY_LENGTH)
  } catch {
    return false
  }
}

export function isCodevalancheDesktopHostNotificationPublishRequest(
  value: unknown,
): value is CodevalancheDesktopHostNotificationPublishRequest {
  const base = [
    "event",
    "eventId",
    "providerTaskId",
    "workspaceId",
    "conversationId",
    "workspaceName",
  ]
  const record = readExactSerializableRecord(value, base)
    ?? readExactSerializableRecord(value, [...base, "approvalId"])
  if (!record) return false
  return typeof record.event === "string"
    && NOTIFICATION_EVENTS.has(record.event)
    && isTrimmedIdentity(record.eventId, MAX_EVENT_IDENTITY_LENGTH)
    && isTrimmedIdentity(record.providerTaskId, MAX_EVENT_IDENTITY_LENGTH)
    && isTrimmedIdentity(record.workspaceId, MAX_WORKSPACE_IDENTITY_LENGTH)
    && isTrimmedIdentity(record.conversationId, MAX_WORKSPACE_IDENTITY_LENGTH)
    && isWorkspaceNameField(record.workspaceName)
    && (!("approvalId" in record) || isTrimmedIdentity(record.approvalId, MAX_EVENT_IDENTITY_LENGTH))
}

export function isCodevalancheDesktopHostNotificationPublishResult(
  value: unknown,
): value is CodevalancheDesktopHostNotificationPublishResult {
  const success = readExactSerializableRecord(
    value,
    ["ok", "delivered", "deduplicated", "muted", "playSound", "href"],
  )
  if (
    success?.ok === true
    && typeof success.delivered === "boolean"
    && typeof success.deduplicated === "boolean"
    && typeof success.muted === "boolean"
    && typeof success.playSound === "boolean"
    && isStudioHref(success.href)
    // A muted answer never delivered and was never a duplicate, and a
    // deduplicated answer was never muted. The producer only ever emits these
    // three combinations, so a fourth is a widened envelope.
    && !(success.muted === true && (success.delivered === true || success.deduplicated === true))
    && !(success.deduplicated === true && success.delivered === true)
  ) return true

  const bareFailure = readExactSerializableRecord(value, ["ok", "error"])
  if (
    bareFailure?.ok === false
    && typeof bareFailure.error === "string"
    && NOTIFICATION_ERRORS.has(bareFailure.error)
  ) return true

  const hrefFailure = readExactSerializableRecord(value, ["ok", "error", "playSound", "href"])
  return hrefFailure?.ok === false
    && typeof hrefFailure.error === "string"
    && NOTIFICATION_ERRORS.has(hrefFailure.error)
    && hrefFailure.playSound === false
    && isStudioHref(hrefFailure.href)
}

export function isCodevalancheDesktopHostMenuActionSubscribeRequest(
  value: unknown,
): value is CodevalancheDesktopHostMenuActionSubscribeRequest {
  return value === undefined
}

export function isCodevalancheDesktopHostMenuActionEvent(
  value: unknown,
): value is CodevalancheDesktopHostMenuAction {
  return typeof value === "string" && MENU_ACTIONS.has(value)
}

export const CODEVALANCHE_DESKTOP_HOST_APP_SHELL_CUTOVER_SCHEMA_IDS = Object.freeze({
  "notifications.publish": Object.freeze([
    "CodevalancheDesktopHostNotificationPublishRequest",
    "CodevalancheDesktopHostNotificationPublishResult",
  ]),
  onMenuAction: Object.freeze([
    "CodevalancheDesktopHostMenuActionSubscribeRequest",
    "CodevalancheDesktopHostMenuActionEvent",
  ]),
})
