import { readExactSerializableRecordOrNull as readExactSerializableRecord } from "./readExactSerializableRecord.ts"

const APP_ICON_IDS: ReadonlySet<string> = new Set(["default", "light", "blue", "midnight"])
const PLATFORM_EFFECT_MAX_ENTRIES = 32
const PLATFORM_EFFECT_MAX_LENGTH = 128

function isExactBoundedStringArray(value: unknown): value is readonly string[] {
  try {
    if (!Array.isArray(value) || value.length > PLATFORM_EFFECT_MAX_ENTRIES) return false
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
        || typeof descriptor.value !== "string"
        || descriptor.value.length === 0
        || descriptor.value.length > PLATFORM_EFFECT_MAX_LENGTH
      ) return false
    }
    return true
  } catch {
    return false
  }
}

function isAppIconId(value: unknown): boolean {
  return typeof value === "string" && APP_ICON_IDS.has(value)
}

export function isCodevalancheDesktopHostAppIconSetResult(value: unknown): boolean {
  const success = readExactSerializableRecord(value, ["ok", "iconId", "persisted", "applied", "skipped"])
  if (
    success?.ok === true
    && isAppIconId(success.iconId)
    && success.persisted === true
    && isExactBoundedStringArray(success.applied)
    && isExactBoundedStringArray(success.skipped)
  ) return true

  const unauthorized = readExactSerializableRecord(value, ["ok", "iconId", "error"])
  if (
    unauthorized?.ok === false
    && unauthorized.iconId === "default"
    && unauthorized.error === "unauthorized_sender"
  ) return true

  const persistenceFailure = readExactSerializableRecord(
    value,
    ["ok", "iconId", "persisted", "applied", "skipped", "error"],
  )
  if (
    persistenceFailure?.ok === false
    && isAppIconId(persistenceFailure.iconId)
    && persistenceFailure.persisted === false
    && isExactBoundedStringArray(persistenceFailure.applied)
    && isExactBoundedStringArray(persistenceFailure.skipped)
    && persistenceFailure.error === "app_icon_persistence_failed"
  ) return true

  const applyFailure = readExactSerializableRecord(
    value,
    ["ok", "iconId", "persisted", "applied", "skipped", "error", "rollback"],
  )
  const rollback = readExactSerializableRecord(applyFailure?.rollback, ["persisted", "applied"])
  return applyFailure?.ok === false
    && isAppIconId(applyFailure.iconId)
    && typeof applyFailure.persisted === "boolean"
    && isExactBoundedStringArray(applyFailure.applied)
    && isExactBoundedStringArray(applyFailure.skipped)
    && applyFailure.error === "app_icon_apply_failed"
    && typeof rollback?.persisted === "boolean"
    && typeof rollback.applied === "boolean"
}

export const CODEVALANCHE_DESKTOP_HOST_PLATFORM_CUTOVER_SCHEMA_IDS = Object.freeze({
  "appIcon.set": Object.freeze([
    "CodevalancheDesktopHostAppIconSetRequest",
    "CodevalancheDesktopHostAppIconSetResult",
  ]),
  computerUsePip: Object.freeze([
    "CodevalancheDesktopHostComputerUsePipRequest",
    "CodevalancheDesktopHostComputerUsePipResult",
  ]),
  getBuildInfo: Object.freeze([
    "CodevalancheDesktopHostBuildInfoRequest",
    "CodevalancheDesktopHostBuildInfoResult",
  ]),
  "windowMaterial.set": Object.freeze([
    "CodevalancheDesktopHostWindowMaterialSetRequest",
    "CodevalancheDesktopHostWindowMaterialSetNoResult",
  ]),
})
