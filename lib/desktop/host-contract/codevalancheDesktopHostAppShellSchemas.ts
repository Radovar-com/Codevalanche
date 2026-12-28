import type { DesktopNotificationFailure, DesktopNotificationSuccess } from "../codevalancheDesktopAppearanceContract.ts"
import { appearance } from "../../generated/contracts/desktop-host/appearance.ts"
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

const notification = appearance.notifications_publish
const limits = notification.request
type OptionalKey = typeof appearance.notificationOptional[number]
export type CodevalancheDesktopHostNotificationPublishRequest = {
  readonly [K in Exclude<keyof typeof limits, OptionalKey>]: K extends "event" ? typeof limits.event[number] : string
} & { readonly [K in OptionalKey]?: string }

type CodevalancheDesktopHostNotificationPublishError =
  | typeof notification.errors[keyof typeof notification.errors]
  | "activity_notification_authority_unavailable"
  | "notification_settings_unavailable"
  | "notification_state_unavailable"
  | "notification_state_write_failed"
  | "native_notification_unavailable"
  | typeof notification.response.Failed.error.const
  | "phone_notification_delivery_failed"

// Delivery records handoff to the OS, not proof the OS showed a toast.
// Historical replies may leave all three flags false or include a retired error.
export type CodevalancheDesktopHostNotificationPublishResult =
  | DesktopNotificationSuccess
  | DesktopNotificationFailure
  | (Omit<DesktopNotificationSuccess, "delivered" | "deduplicated" | "muted"> & {
      readonly delivered: false; readonly deduplicated: false; readonly muted: false
    })
  | { readonly ok: false; readonly error: CodevalancheDesktopHostNotificationPublishError }
  | (Omit<Extract<DesktopNotificationFailure, { href: string }>, "error"> & {
      readonly error: CodevalancheDesktopHostNotificationPublishError
    })

const MAX_HREF_LENGTH = 2_048

const NOTIFICATION_EVENTS: ReadonlySet<string> = new Set(limits.event)
const NOTIFICATION_ERRORS: ReadonlySet<string> = new Set([
  ...Object.values(notification.errors),
  "activity_notification_authority_unavailable",
  "notification_settings_unavailable",
  "notification_state_unavailable",
  "notification_state_write_failed",
  "native_notification_unavailable",
  notification.response.Failed.error.const,
  "phone_notification_delivery_failed",
])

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
    && value.length <= limits.workspaceName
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
    return isTrimmedIdentity(workspaceId, limits.workspaceId)
      && isTrimmedIdentity(conversationId, limits.conversationId)
  } catch {
    return false
  }
}

/** Keeps the generated names, so a field the shell renames stops the type check. */
const keysOf = <Shape extends object>(shape: Shape) => Object.keys(shape) as (keyof Shape & string)[]

export function isCodevalancheDesktopHostNotificationPublishRequest(
  value: unknown,
): value is CodevalancheDesktopHostNotificationPublishRequest {
  type Optional = typeof appearance.notificationOptional[number]
  const base = keysOf(limits).filter((key): key is Exclude<keyof typeof limits, Optional> =>
    !appearance.notificationOptional.some(optional => optional === key))
  const record = readExactSerializableRecord(value, base)
    ?? readExactSerializableRecord(value, [...base, ...appearance.notificationOptional])
  if (!record) return false
  return typeof record.event === "string"
    && NOTIFICATION_EVENTS.has(record.event)
    && isTrimmedIdentity(record.eventId, limits.eventId)
    && isTrimmedIdentity(record.providerTaskId, limits.providerTaskId)
    && isTrimmedIdentity(record.workspaceId, limits.workspaceId)
    && isTrimmedIdentity(record.conversationId, limits.conversationId)
    && isWorkspaceNameField(record.workspaceName)
    && (!("approvalId" in record) || isTrimmedIdentity(record.approvalId, limits.approvalId))
}

export function isCodevalancheDesktopHostNotificationPublishResult(
  value: unknown,
): value is CodevalancheDesktopHostNotificationPublishResult {
  const success = readExactSerializableRecord(
    value,
    keysOf(notification.response.Delivered),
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

  const bareFailure = readExactSerializableRecord(value, keysOf(notification.response.Invalid))
  if (
    bareFailure?.ok === false
    && typeof bareFailure.error === "string"
    && NOTIFICATION_ERRORS.has(bareFailure.error)
  ) return true

  const hrefFailure = readExactSerializableRecord(value, keysOf(notification.response.Failed))
  return hrefFailure?.ok === false
    && typeof hrefFailure.error === "string"
    && NOTIFICATION_ERRORS.has(hrefFailure.error)
    && hrefFailure.playSound === false
    && isStudioHref(hrefFailure.href)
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
