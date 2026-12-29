/**
 * The renderer's view of the power authority.
 *
 * Everything here is READ or PUBLISH. There is no method that changes a power
 * plan, and `openWindowsPowerSettings()` takes no argument — the Windows URI is
 * a constant inside Electron main, so nothing a renderer sends can be turned
 * into a protocol handler of its own choosing.
 *
 * On the web build the bridge is absent, and every call answers
 * `{ ok: false, error: "unavailable" }` rather than throwing: Performance & Power
 * is a desktop surface, and a browser tab must render it as unavailable instead
 * of crashing.
 */

import {
  desktopPowerPublicationReceipt, subscribeDesktopPower, desktopPowerStatus, readDesktopPowerSettings,
  type DesktopPowerInterruption, type DesktopPowerPublication,
} from "../generated/contracts/desktop-host/index.ts"

/** `activityState` is the machine's own state; polls that can wait plan their pace from it. */
export type CodevalancheDesktopPowerStatusAnswer = ReturnType<typeof desktopPowerStatus>

export type CodevalancheDesktopPowerSleepInterruption = DesktopPowerInterruption

type CodevalancheDesktopPowerBridge = {
  getStatus: () => Promise<unknown>
  publishActivity: (
    claims: DesktopPowerPublication["claims"],
  ) => Promise<unknown>
  openWindowsPowerSettings: () => Promise<unknown>
  onEvent: (callback: (frame: unknown) => void) => () => void
}

function bridge(): CodevalancheDesktopPowerBridge | null {
  if (typeof window === "undefined") return null
  const desktop = (window as unknown as {
    codevalancheDesktop?: { power?: CodevalancheDesktopPowerBridge }
  }).codevalancheDesktop
  return desktop?.power ?? null
}

export function isCodevalancheDesktopPowerSurfaceAvailable(): boolean {
  return bridge() !== null
}

export async function readCodevalancheDesktopPowerStatus(): Promise<CodevalancheDesktopPowerStatusAnswer> {
  const power = bridge()
  if (!power) {
    return { ok: false, error: "unavailable", authorityAvailable: false, activeTaskCount: 0 }
  }
  try {
    return desktopPowerStatus(await power.getStatus())
  } catch {
    return { ok: false, error: "unavailable", authorityAvailable: false, activeTaskCount: 0 }
  }
}

/**
 * Publishes this window's qualifying work. Sending an EMPTY list is how work
 * ends: the owner's whole claim set is replaced every time, so nothing has to
 * remember to retract an individual task.
 */
export async function publishCodevalancheDesktopPowerActivity(
  claims: DesktopPowerPublication["claims"],
): Promise<{ ok: boolean; activeTaskCount?: number; held?: boolean }> {
  const power = bridge()
  if (!power) return { ok: false }
  try {
    return desktopPowerPublicationReceipt(await power.publishActivity(claims))
  } catch {
    return { ok: false }
  }
}

export async function openCodevalancheDesktopWindowsPowerSettings(): Promise<{
  readonly ok: boolean
  readonly error?: string
}> {
  const power = bridge()
  if (!power) return { ok: false, error: "unavailable" }
  try {
    return readDesktopPowerSettings(await power.openWindowsPowerSettings()) ?? { ok: false, error: "open_failed" }
  } catch {
    return { ok: false, error: "open_failed" }
  }
}

export function subscribeCodevalancheDesktopPowerEvents(
  callback: (frame: CodevalancheDesktopPowerSleepInterruption) => void,
): () => void {
  const power = bridge()
  if (!power) return () => {}
  try {
    return subscribeDesktopPower(power, event => {
      if (event.type === "sleepInterruption") callback(event)
    })
  } catch {
    return () => {}
  }
}
