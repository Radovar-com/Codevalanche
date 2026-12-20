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

import type {
  CodevalancheDesktopLidCloseAction,
  CodevalancheDesktopPowerSource,
} from "./codevalancheDesktopWindowsPowerContract.ts"
import type { CodevalancheDesktopPowerQualifyingKind } from "./codevalancheDesktopPowerActivity.ts"
import type { CodevalancheDesktopActivityState } from "./codevalancheDesktopBackgroundActivityPolicy.ts"

type CodevalancheDesktopPowerStatusView = {
  readonly held: boolean
  readonly activeTaskCount: number
  readonly lidCloseAction: CodevalancheDesktopLidCloseAction
  readonly powerSource: CodevalancheDesktopPowerSource
  readonly capabilities: {
    readonly systemRequiredRequest: boolean
    readonly lidPolicyRead: boolean
  }
}

export type CodevalancheDesktopPowerStatusResult =
  | {
    readonly ok: true
    readonly status: CodevalancheDesktopPowerStatusView
    readonly authorityAvailable: boolean
    readonly activeTaskCount: number
    readonly holdReason: string
    /**
     * The machine's state, measured in Electron main (OS idle clock, lock
     * screen, power source). Renderers plan NONCRITICAL poll intervals from it;
     * nothing about it is a user preference.
     */
    readonly activityState: CodevalancheDesktopActivityState
  }
  | {
    readonly ok: false
    readonly error: string
    readonly authorityAvailable: boolean
    readonly activeTaskCount: number
  }

export type CodevalancheDesktopPowerSleepInterruption = {
  readonly type: "sleepInterruption"
  readonly suspendedAtMs: number
  readonly resumedAtMs: number | null
  readonly activeTaskCountAtSuspend: number
  readonly executedWhileSuspended: false
  readonly reconciled: boolean
}

type CodevalancheDesktopPowerBridge = {
  getStatus: () => Promise<CodevalancheDesktopPowerStatusResult>
  publishActivity: (
    claims: ReadonlyArray<{ kind: CodevalancheDesktopPowerQualifyingKind; workId: string }>,
  ) => Promise<{ ok: boolean; activeTaskCount?: number; held?: boolean; holdReason?: string }>
  openWindowsPowerSettings: () => Promise<{ ok: boolean; error?: string; mutatedPowerPlan?: boolean }>
  onEvent: (callback: (frame: CodevalancheDesktopPowerSleepInterruption) => void) => () => void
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

export async function readCodevalancheDesktopPowerStatus(): Promise<CodevalancheDesktopPowerStatusResult> {
  const power = bridge()
  if (!power) {
    return { ok: false, error: "unavailable", authorityAvailable: false, activeTaskCount: 0 }
  }
  try {
    return await power.getStatus()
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
  claims: ReadonlyArray<{ kind: CodevalancheDesktopPowerQualifyingKind; workId: string }>,
): Promise<{ ok: boolean; activeTaskCount?: number; held?: boolean }> {
  const power = bridge()
  if (!power) return { ok: false }
  try {
    return await power.publishActivity(claims)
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
    return await power.openWindowsPowerSettings()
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
    return power.onEvent(callback)
  } catch {
    return () => {}
  }
}
