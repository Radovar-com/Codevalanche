/**
 * The microphones the dictation menu offers, from `enumerateDevices()`.
 *
 * WINDOWS LISTS EVERY MICROPHONE UP TO THREE TIMES. Chromium adds two aliases
 * in front of the real endpoints: deviceId "default" ("Default - Microphone
 * (Realtek(R) Audio)") and deviceId "communications" ("Communications - …"),
 * with the label prefix in the system's language. Shown as they come, one
 * laptop microphone is three rows and the person cannot tell which one is
 * real. An alias is dropped when the same physical device is also listed on
 * its own (same `groupId`, or the alias's label ends with that device's
 * label); it is kept only when it is the sole entry for its device.
 *
 * BEFORE MICROPHONE PERMISSION every label is empty and ids are blank or
 * per-origin placeholders. There is nothing honest to list then, so the menu
 * shows one row for the default microphone (`labelsAvailable: false`).
 *
 * Pure: no `navigator` here; the caller passes the list.
 */

export type CodevalancheVoiceMediaDeviceLike = {
  readonly deviceId: string
  readonly groupId?: string
  readonly kind: string
  readonly label: string
}

export type CodevalancheVoiceInputDevice = {
  readonly deviceId: string
  readonly label: string
  /** The device the system's "Default" alias points at. */
  readonly isSystemDefault: boolean
}

export type CodevalancheVoiceInputDeviceList = {
  readonly labelsAvailable: boolean
  readonly devices: readonly CodevalancheVoiceInputDevice[]
}

const ALIAS_IDS = new Set(["default", "communications"])

/** "Default - Microphone (X)" → "Microphone (X)"; any language's prefix. */
function stripAliasPrefix(label: string): string {
  const index = label.indexOf(" - ")
  return index >= 0 ? label.slice(index + 3).trim() : label.trim()
}

function sameDevice(alias: CodevalancheVoiceMediaDeviceLike, real: CodevalancheVoiceMediaDeviceLike): boolean {
  if (alias.groupId && real.groupId && alias.groupId === real.groupId) return true
  const realLabel = real.label.trim()
  return realLabel.length > 0 && (stripAliasPrefix(alias.label) === realLabel || alias.label.trim().endsWith(`- ${realLabel}`))
}

export function listCodevalancheVoiceInputDevices(
  entries: readonly CodevalancheVoiceMediaDeviceLike[],
): CodevalancheVoiceInputDeviceList {
  const inputs = entries.filter((entry) => entry.kind === "audioinput")
  const labelsAvailable = inputs.some((entry) => entry.label.trim().length > 0)
  if (!labelsAvailable) return { labelsAvailable: false, devices: [] }
  const real = inputs.filter((entry) => !ALIAS_IDS.has(entry.deviceId) && entry.deviceId.trim().length > 0)
  const defaultAlias = inputs.find((entry) => entry.deviceId === "default") ?? null
  const devices: CodevalancheVoiceInputDevice[] = []
  const seen = new Set<string>()
  for (const entry of real) {
    if (seen.has(entry.deviceId)) continue
    seen.add(entry.deviceId)
    devices.push({
      deviceId: entry.deviceId,
      label: entry.label.trim() || stripAliasPrefix(entry.label),
      isSystemDefault: defaultAlias !== null && sameDevice(defaultAlias, entry),
    })
  }
  // An alias with no real twin is the only way to reach that device: keep it,
  // without the "Default - " prefix. Both aliases may point at one such
  // device; it is listed once.
  for (const alias of inputs.filter((entry) => ALIAS_IDS.has(entry.deviceId))) {
    if (real.some((entry) => sameDevice(alias, entry))) continue
    const label = stripAliasPrefix(alias.label)
    if (!label || devices.some((device) => device.label === label)) continue
    devices.push({ deviceId: alias.deviceId, label, isSystemDefault: alias.deviceId === "default" })
  }
  return { labelsAvailable: true, devices }
}

/**
 * The row that carries the tick: the saved choice while that device is still
 * connected, otherwise the system default (which is what capture falls back
 * to), otherwise the first device.
 */
export function resolveCodevalancheVoiceActiveInputDeviceId(
  list: CodevalancheVoiceInputDeviceList,
  chosen: string | null | undefined,
): string | null {
  if (chosen && list.devices.some((device) => device.deviceId === chosen)) return chosen
  return list.devices.find((device) => device.isSystemDefault)?.deviceId ?? list.devices[0]?.deviceId ?? null
}
