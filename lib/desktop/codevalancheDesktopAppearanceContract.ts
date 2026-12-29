import { readExactSerializableRecordOrNull as record } from "../core/readExactSerializableRecord.ts"
import { readExactSerializableArray } from "../core/readExactSerializableArray.ts"
import { isCodevalancheDesktopHostNotificationPublishResult as isLegacyNotification } from "./host-contract/codevalancheDesktopHostAppShellSchemas.ts"
import { appearance } from "../generated/contracts/desktop-host/appearance.ts"
import type { CodevalancheAppIconId } from "../ui/codevalanche-app-icon.ts"

type FieldRule =
  | { const: boolean | string }
  | { type: "integer"; maximum: number }
  | { type: "boolean" }
  | { type: "string"; maxUtf16?: number }
  | { type: "array"; items: readonly string[]; maxItems: number }
  | { type: "object"; fields: AppearanceRules }
interface AppearanceRules { readonly [name: string]: FieldRule }
type Data<F> = F extends { const: infer V } ? V :
  F extends { type: "integer" } ? number :
  F extends { type: "string" } ? string :
  F extends { type: "boolean" } ? boolean :
  F extends { type: "array"; items: readonly (infer V)[] } ? readonly V[] :
  F extends { type: "object"; fields: infer S extends AppearanceRules } ? CheckedData<S> : never
type CheckedData<S extends AppearanceRules> = { [K in keyof S]: Data<S[K]> }

// Only operate on a private copy. Nested records and arrays also become
// snapshots, so validating a getter or reading a bridge twice is unnecessary.
function validate<S extends AppearanceRules>(copy: Record<string, unknown>, fields: S): copy is CheckedData<S> {
  for (const [key, field] of Object.entries(fields)) {
    const value = copy[key]
    if ("const" in field) {
      if (value !== field.const) return false
    } else if (field.type === "boolean") {
      if (typeof value !== "boolean") return false
    } else if (field.type === "integer") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > field.maximum) return false
    } else if (field.type === "string") {
      if (typeof value !== "string" || (field.maxUtf16 !== undefined && value.length > field.maxUtf16)) return false
    } else if (field.type === "array") {
      const items = readExactSerializableArray(value, field.maxItems)
      if (!items?.every(entry => typeof entry === "string" && field.items.includes(entry))) return false
      copy[key] = items
    } else if (field.type === "object") {
      const nested = read(value, field.fields)
      if (!nested) return false
      copy[key] = nested
    } else return false
  }
  return true
}

function read<S extends AppearanceRules>(raw: unknown, fields: S): CheckedData<S> | null {
  const snapshot = record(raw, Object.keys(fields))
  if (!snapshot) return null
  const copy = { ...snapshot }
  return validate(copy, fields) ? copy : null
}

const setIcon = appearance.app_icon_set
const build = appearance.get_build_info.response
const badge = appearance.app_icon_set_badge
const boot = appearance.boot_report_milestone
const published = appearance.notifications_publish.response
export const desktopAppIconIds = setIcon.request.iconId
export const desktopAppIconSurfaces = setIcon.response.Saved.applied.items
export const desktopBadgeLimit = badge.request.count
export type DesktopBuildInfo = CheckedData<typeof build.Info>
export type DesktopIconRequest = { [K in keyof typeof setIcon.request]: typeof setIcon.request[K][number] }
export type DesktopBadgeRequest = { readonly [K in keyof typeof badge.request]: number }

function platformFailure(raw: unknown, errors: typeof setIcon.errors) {
  const failure = record(raw, ["ok", "error"])
  if (failure?.ok === false) {
    for (const error of Object.values(errors)) if (failure.error === error) return { ok: false, error } as const
  }
  return null
}
export type PlatformFailure = NonNullable<ReturnType<typeof platformFailure>>

// A transport outcome belongs to Studio. Keep the serialized DesktopHost types unchanged.
const invalid = { ok: false, kind: "invalid" } as const
export const desktopAppearanceUnavailable = { ok: false, kind: "unavailable" } as const
type NativeReply<T> = T extends { kind: string } ? T extends { error: string } ? Omit<T, "kind"> : never : T

function failure<T extends { ok: false; error: string }>(reply: T | null) {
  if (!reply) return invalid
  const kind = reply.error === setIcon.errors.unavailable || reply.error === build.Unavailable.error.const
      || reply.error === "activity_notification_authority_unavailable" || reply.error === "native_notification_unavailable"
    ? "unavailable"
    : reply.error === setIcon.errors.result || reply.error === appearance.notifications_publish.errors.result ? "invalid" : "refused"
  return { ...reply, kind } as const
}
export async function invokeDesktopIconGet(get?: () => Promise<unknown>) {
  if (typeof get !== "function") return desktopAppearanceUnavailable
  let raw: unknown
  try { raw = await get() } catch { return desktopAppearanceUnavailable }
  const reply = read(raw, appearance.app_icon_get.response.Selected)
  const iconId = desktopAppIconIds.find(id => id === reply?.iconId)
  return iconId ? { iconId } : failure(platformFailure(raw, appearance.app_icon_get.errors))
}

// Older hosts report both persistence flags independently on apply failure.
const change = setIcon.response
const previousApply = {
  ...change.NotApplied, persisted: { type: "boolean" },
  rollback: { ...change.NotApplied.rollback, fields: {
    ...change.NotApplied.rollback.fields, persisted: { type: "boolean" },
  } },
} as const

export async function invokeDesktopIconSet(set: ((id: CodevalancheAppIconId) => Promise<unknown>) | undefined, id: CodevalancheAppIconId) {
  if (!desktopAppIconIds.includes(id)) return invalid
  if (typeof set !== "function") return desktopAppearanceUnavailable
  let raw: unknown
  try { raw = await set(id) } catch { return desktopAppearanceUnavailable }
  const reply = read(raw, change.Saved) ?? read(raw, change.NotSaved)
    ?? read(raw, change.NotApplied) ?? read(raw, previousApply)
  if (!reply) return failure(read(raw, change.Denied) ?? platformFailure(raw, setIcon.errors))
  if (reply.iconId !== id) return invalid
  return reply.ok ? { ...reply, iconId: id } : failure({ ...reply, iconId: id })
}

export async function invokeDesktopBuildInfo(get?: () => unknown) {
  if (typeof get !== "function") return desktopAppearanceUnavailable
  let raw: unknown
  try { raw = await get() } catch { return desktopAppearanceUnavailable }
  const info = read(raw, build.Info)
  if (info) return info.appName.trim() && info.version.trim() ? info : invalid
  return failure(read(raw, build.Unavailable) ?? platformFailure(raw, appearance.get_build_info.errors))
}

export function readDesktopBootReceipt(raw: unknown) {
  const accepted = read(raw, boot.response.Accepted)
  if (accepted) return accepted
  const refused = read(raw, boot.response.Refused)
  if (refused) {
    for (const error of Object.values(boot.errors)) if (error === refused.error) return failure({ ...refused, error })
  }
  return invalid
}

export async function invokeDesktopBadge(set: ((count: number) => unknown) | undefined, count: DesktopBadgeRequest["count"]) {
  if (!Number.isSafeInteger(count) || count < 0 || count > desktopBadgeLimit) return invalid
  if (typeof set !== "function") return desktopAppearanceUnavailable
  let raw: unknown
  try { raw = await Promise.resolve().then(() => set(count)) } catch { return desktopAppearanceUnavailable }
  const reply = read(raw, badge.response.Applied)
  if (reply) return reply.count === count ? reply : invalid
  const refused = read(raw, badge.response.Failed) ?? read(raw, badge.response.Invalid)
    ?? platformFailure(raw, badge.errors)
  if (refused) return failure(refused)
  const legacy = record(raw, ["ok", "error"])
  return legacy?.ok === false && typeof legacy.error === "string" ? failure({ ok: false, error: legacy.error }) : invalid
}

export type DesktopNotificationSuccess = CheckedData<typeof published.Delivered> | CheckedData<typeof published.Duplicate>
  | CheckedData<typeof published.Muted>
export type DesktopNotificationFailure = CheckedData<typeof published.Failed> | CheckedData<typeof published.Invalid>

export function readDesktopNotification(raw: unknown) {
  const reply = read(raw, published.Delivered) ?? read(raw, published.Duplicate)
    ?? read(raw, published.Muted) ?? read(raw, published.Failed) ?? read(raw, published.Invalid)
  if (reply) return reply.ok ? reply : failure(reply)
  const refused = record(raw, Object.keys(published.Invalid)) ?? record(raw, Object.keys(published.Failed))
  if (refused && isLegacyNotification(refused) && !refused.ok) return failure(refused)
  // The retired host could leave all three disposition flags clear.
  const unreported = read(raw, { ...published.Muted, muted: { const: false } } as const)
  if (unreported) return unreported
  // Older publishers acknowledged only the sound decision.
  const legacy = record(raw, ["ok", "playSound"])
  if (legacy?.ok === true && typeof legacy.playSound === "boolean") return { ok: true, playSound: legacy.playSound } as const
  return invalid
}

export type DesktopIconChange = Extract<NativeReply<Awaited<ReturnType<typeof invokeDesktopIconSet>>>, { iconId: string }>
export type DesktopBadgeResult = NativeReply<Awaited<ReturnType<typeof invokeDesktopBadge>>>
export type DesktopBootReport = NativeReply<ReturnType<typeof readDesktopBootReceipt>>
export type BuildFailure = Exclude<NativeReply<Awaited<ReturnType<typeof invokeDesktopBuildInfo>>>, DesktopBuildInfo>
