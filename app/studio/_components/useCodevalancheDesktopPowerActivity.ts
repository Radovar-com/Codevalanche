"use client"

import { useEffect, useMemo, useRef } from "react"
import { getStateNotificationClient } from "@/lib/desktop/notifications/stateNotificationClient"

import {
  CODEVALANCHE_DESKTOP_POWER_LEASE_HEARTBEAT_MS,
  type CodevalancheDesktopPowerQualifyingKind,
} from "@/lib/desktop/codevalancheDesktopPowerActivity"
import { publishCodevalancheDesktopPowerActivity } from "@/lib/desktop/codevalancheDesktopPowerClient"
import { createCodevalancheDesktopPowerClaimPublisher } from "@/lib/desktop/codevalancheDesktopPowerSources"
import type { CodevalancheDesktopPowerClaimInput } from "@/lib/desktop/codevalancheDesktopPowerActivity"
import {
  buildCodevalancheRunningWorkPowerClaims,
  CODEVALANCHE_RUNNING_WORK_POWER_REFRESH_MS,
  codevalancheRunningWorkPowerClaimsKey,
} from "./codevalancheRunningWorkPowerClaims"

/**
 * Publishes this window's qualifying work to the power authority.
 *
 * WHY A HEARTBEAT. Main holds the claims as LEASES: if this renderer stops
 * talking — a crash, a hang, a closed window — the claims expire on their own
 * and the power request is released without anybody having to notice. So the
 * hook re-publishes on a timer while work is running, and publishes an EMPTY
 * list the moment it is not, which retracts everything immediately.
 *
 * WHAT THIS IS NOT. It is not a switch. The setting decides whether the request
 * is made at all (`decideCodevalancheDesktopPowerHold`); this hook only reports
 * what is true.
 */
let heartbeat: ReturnType<typeof setInterval> | null = null

const publisher = createCodevalancheDesktopPowerClaimPublisher((claims) => {
  void publishCodevalancheDesktopPowerActivity(claims)
  if (claims.length > 0 && heartbeat === null) {
    heartbeat = setInterval(() => {
      void publishCodevalancheDesktopPowerActivity(publisher.snapshot())
    }, CODEVALANCHE_DESKTOP_POWER_LEASE_HEARTBEAT_MS)
  }
  if (claims.length === 0 && heartbeat !== null) {
    clearInterval(heartbeat)
    heartbeat = null
  }
})

/**
 * Publish what is true RIGHT NOW, claims or none, and report whether main
 * accepted it. The update handoff reads main's activity snapshot to prove
 * the app is quiescent before it restarts; that snapshot only ever came
 * from the publisher above, which speaks the first time a claim changes —
 * so an app that had not started a single task since launch had no
 * snapshot at all, and "Restart to update" was refused with
 * `update_activity_unavailable` (the owner's report, 2026-09-03). The
 * handoff calls this first, so the truth is on record before it asks.
 */
export async function publishCodevalancheDesktopPowerActivitySnapshotNow(): Promise<boolean> {
  const result = await publishCodevalancheDesktopPowerActivity(publisher.snapshot())
  return result.ok === true
}

export function useCodevalancheDesktopPowerActivity(input: {
  readonly kind: CodevalancheDesktopPowerQualifyingKind
  readonly workId: string
  readonly active: boolean
}): void {
  const { kind, workId, active } = input
  const claims = useMemo(
    () => active && workId.trim() ? [{ kind, workId }] : [],
    [active, kind, workId],
  )
  useCodevalancheDesktopPowerActivities(claims)
}

/**
 * R2-9: every live run in the profile's Running list is qualifying work,
 * whichever conversation is on screen. `refresh` re-reads that list; it is
 * called while a claim is held and the window is hidden (the list's own poll
 * pauses then), so a run that ends while minimized stops holding the PC awake.
 */
export function useCodevalancheRunningWorkPowerClaims(input: {
  readonly items: Parameters<typeof buildCodevalancheRunningWorkPowerClaims>[0]
  readonly refresh: () => void
}): void {
  const key = codevalancheRunningWorkPowerClaimsKey(buildCodevalancheRunningWorkPowerClaims(input.items))
  const claims = useMemo<readonly CodevalancheDesktopPowerClaimInput[]>(
    () => key
      ? key.split("|").map((entry) => {
        const separator = entry.indexOf(":")
        return { kind: entry.slice(0, separator) as CodevalancheDesktopPowerClaimInput["kind"], workId: entry.slice(separator + 1) }
      })
      : [],
    [key],
  )
  useCodevalancheDesktopPowerActivities(claims)
  const refreshRef = useRef(input.refresh)
  refreshRef.current = input.refresh
  const holding = claims.length > 0
  useEffect(() => {
    if (!holding) return
    let release: (() => void) | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    function refreshHidden() {
      if (document.visibilityState === "hidden") refreshRef.current()
    }
    function armLeaseCheck() {
      clearInterval(timer)
      timer = setInterval(refreshHidden, CODEVALANCHE_RUNNING_WORK_POWER_REFRESH_MS)
    }
    function stop() {
      release?.()
      release = undefined
      clearInterval(timer)
    }
    function syncVisibility() {
      if (document.visibilityState !== "hidden") { stop(); return }
      if (release) return
      // A lost worker lease can expire without a final write. Recheck after one
      // quiet period; a running notification gets the same answer immediately.
      armLeaseCheck()
      release = getStateNotificationClient().subscribe("running", () => {
        refreshHidden()
        armLeaseCheck()
      })
    }
    document.addEventListener("visibilitychange", syncVisibility)
    syncVisibility()
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility)
      stop()
    }
  }, [holding])
}

export function useCodevalancheDesktopPowerActivities(
  claims: readonly CodevalancheDesktopPowerClaimInput[],
): void {
  useEffect(() => {
    if (claims.length === 0) return
    // `retain` shares this renderer owner's full claim set with every other
    // mounted source. A terminal finishing therefore cannot retract a running
    // agent or automation claim, and an error plus unmount is harmless.
    const releases = claims.map((claim) => publisher.retain(claim))
    return () => releases.forEach((release) => release())
  }, [claims])
}
