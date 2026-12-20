"use client"

import { useEffect, useState } from "react"

import {
  subscribeCodevalancheDesktopPowerEvents,
  type CodevalancheDesktopPowerSleepInterruption,
} from "@/lib/desktop/codevalancheDesktopPowerClient"

/**
 * The last time this PC slept while work was in flight.
 *
 * The frame comes from the native power authority's durable ledger, so it
 * survives the sleep AND the app: a suspend recorded by a process that never
 * came back is reported at the next launch. Its `executedWhileSuspended` field
 * is always false and is refused by main otherwise, which is the whole point —
 * the product reconciles an interrupted run and never claims it kept running.
 */
export function useCodevalancheDesktopSleepInterruption():
  CodevalancheDesktopPowerSleepInterruption | null {
  const [interruption, setInterruption] = useState<CodevalancheDesktopPowerSleepInterruption | null>(null)

  useEffect(() => {
    return subscribeCodevalancheDesktopPowerEvents((frame) => {
      if (frame?.type !== "sleepInterruption") return
      // Defence in depth: main already refuses a frame claiming execution during
      // suspend. If one ever reached here, it would be dropped rather than shown.
      if (frame.executedWhileSuspended !== false) return
      setInterruption(frame)
    })
  }, [])

  return interruption
}
