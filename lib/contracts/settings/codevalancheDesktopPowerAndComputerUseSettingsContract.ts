// Performance & Power and Computer Use preferences: types, defaults and
// normalization. Re-exported by codevalancheDesktopSettings.ts.

/**
 * Performance & Power preferences.
 *
 * ONE key, and it is OFF by default. Asking Windows to suppress its idle sleep
 * timer is a real change to how someone's machine behaves — on a laptop in a
 * bag it is the difference between a warm device and a cool one — so it is never
 * on for a user who did not choose it. The setting grants exactly one thing (see
 * `codevalancheDesktopWindowsPowerContract.ts`): the idle timer will not fire
 * while a qualifying task is running. It is not a hardware-acceleration switch,
 * a background profile, or a promise about closed lids.
 */
export type CodevalancheDesktopPowerSettings = {
  /** Opt-in. OFF by default; no power request is ever issued until it is on. */
  readonly keepAwakeDuringActiveTasks: boolean
}

export type CodevalancheDesktopComputerUseSettings = {
  /** Master device preference. Enabling it grants no application access. */
  readonly enabled: boolean
  // CU-W11 / M-CU::F11: the residual `restoreHiddenApps` preference was
  // removed. The host never hides an application (CU-10), so the field
  // described nothing; a stored value is dropped by normalization.
}

// ---------------------------------------------------------------------------
// Power settings defaults & normalization
// ---------------------------------------------------------------------------
/** Off. A power request nobody asked for is a power request nobody wanted. */
export function createDefaultCodevalancheDesktopPowerSettings(): CodevalancheDesktopPowerSettings {
  return { keepAwakeDuringActiveTasks: false }
}
/**
 * Any missing, partial or malformed value normalizes to OFF.
 *
 * `=== true` rather than a truthiness test on purpose: a legacy file carrying
 * `"yes"`, `1` or `{}` must not be read as consent to change how this machine
 * sleeps. The safe value is also the default, so a bad value costs a re-pick.
 */
export function normalizeCodevalancheDesktopPowerSettings(
  input: unknown,
): CodevalancheDesktopPowerSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return createDefaultCodevalancheDesktopPowerSettings()
  }
  return {
    keepAwakeDuringActiveTasks:
      (input as Record<string, unknown>).keepAwakeDuringActiveTasks === true,
  }
}

export function createDefaultCodevalancheDesktopComputerUseSettings(): CodevalancheDesktopComputerUseSettings {
  return {
    enabled: false,
  }
}

export function normalizeCodevalancheDesktopComputerUseSettings(
  input: unknown,
): CodevalancheDesktopComputerUseSettings {
  const defaults = createDefaultCodevalancheDesktopComputerUseSettings()
  if (!input || typeof input !== "object" || Array.isArray(input)) return defaults
  const raw = input as Record<string, unknown>
  return {
    enabled: raw.enabled === true,
  }
}
