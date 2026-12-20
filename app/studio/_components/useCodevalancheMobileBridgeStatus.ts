"use client"

import { useEffect, useState } from "react"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"

import {
  isCodevalancheMobileBridgeConnected,
  readCodevalancheDesktopMobileBridge,
  readCodevalancheMobilePhonePresence,
  type CodevalancheMobileBridgeDevice,
  type CodevalancheMobileBridgeState,
  type CodevalancheMobilePhonePresence,
} from "@/lib/desktop/codevalancheDesktopMobileBridge"

/**
 * Fifteen seconds, not three.
 *
 * Pairing a phone is a deliberate act the user performs once; the dot only has
 * to catch up shortly after, and this surface is always mounted. A tighter loop
 * would buy nothing and cost a poll on every studio window for the life of the
 * session.
 */
const MOBILE_BRIDGE_POLL_MS = 15_000

export type CodevalancheMobileBridgeStatus = {
  /** False on a host with no bridge at all: the button hides rather than lying. */
  readonly available: boolean
  /** A phone is paired and the bridge is up. Not proof the phone is there. */
  readonly connected: boolean
  readonly deviceCount: number
  /**
   * What the button may truthfully say (audit B, D13): access off, nothing
   * paired, paired but not heard from recently, or connected now.
   */
  readonly presence: CodevalancheMobilePhonePresence
}

/**
 * Reads whether a phone is paired and whether it is there now, for the sidebar's status button.
 *
 * `enabled` is the phone companion preview flag: false reads nothing at all
 * (no poll of the shell), and the status is "unavailable".
 */
export function useCodevalancheMobileBridgeStatus(enabled = true): CodevalancheMobileBridgeStatus {
  const [state, setState] = useState<CodevalancheMobileBridgeState | null>(null)
  const [devices, setDevices] = useState<readonly CodevalancheMobileBridgeDevice[] | null>(null)
  const [readAt, setReadAt] = useState(0)
  const [available, setAvailable] = useState(false)

  useEffect(() => {
    const bridge = enabled ? readCodevalancheDesktopMobileBridge() : null
    setAvailable(Boolean(bridge))
    if (!bridge) {
      setState(null)
      setDevices(null)
      return
    }
    let cancelled = false
    let reading = false
    const read = async () => {
      if (reading) return
      reading = true
      try {
        const next = await bridge.getState()
        // The device list is read only while a paired phone could be talking
        // to a running bridge: with access off the shell would have to open a
        // short-lived host just to answer, every fifteen seconds.
        const listed = isCodevalancheMobileBridgeConnected(next) && typeof bridge.listDevices === "function"
          ? await bridge.listDevices().catch(() => null)
          : null
        if (!cancelled) {
          setState(next)
          setDevices(listed?.ok === true && Array.isArray(listed.devices) ? listed.devices : null)
          setReadAt(Date.now())
        }
      } catch {
        // A bridge that cannot answer is not a connected one. Clearing beats
        // holding the last success, which would leave a green dot over a phone
        // that has since been revoked.
        if (!cancelled) {
          setState(null)
          setDevices(null)
          setReadAt(Date.now())
        }
      } finally {
        reading = false
      }
    }
    const cancelPoll = startVisibleCompletionScheduledBrowserPoll(read, MOBILE_BRIDGE_POLL_MS)
    return () => {
      cancelled = true
      cancelPoll()
    }
  }, [enabled])

  return {
    available,
    connected: isCodevalancheMobileBridgeConnected(state),
    deviceCount: state?.deviceCount ?? 0,
    presence: readCodevalancheMobilePhonePresence(state, devices, readAt),
  }
}
