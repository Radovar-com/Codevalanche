"use client"

import { useEffect, useState } from "react"
import type { CodevalancheDesktopRuntimeInventory } from "@/lib/desktop/codevalancheDesktopRuntimeInventory"
import {
  scheduleCodevalancheDesktopRuntimeInventoryAfterFirstPaint,
  startCodevalancheDesktopRuntimeInventoryWakeRefresh,
  warmCodevalancheDesktopRuntimeInventory,
} from "@/lib/desktop/codevalancheDesktopRuntimeInventoryClient"
import { subscribeToCodevalancheWake } from "@/lib/ui/codevalancheWakeSignal"
import { subscribeCodevalancheDesktopProviderRuntimeChanged } from "@/app/studio/settings/_components/codevalancheDesktopProviderRuntimeEvents"
import { selectCodevalancheStudioStartHarness } from "./codevalancheStudioStartHarnessModel"

export function useCodevalancheStudioRuntimeInventory() {
  const [runtimeInventory, setRuntimeInventory] = useState<{
    loaded: boolean
    inventory: CodevalancheDesktopRuntimeInventory | null
  }>({ loaded: false, inventory: null })

  useEffect(() => {
    let active = true
    let refreshGeneration = 0
    let backgroundInventory: ReturnType<typeof startCodevalancheDesktopRuntimeInventoryWakeRefresh> | null = null
    const keep = (result: { inventory: CodevalancheDesktopRuntimeInventory | null }) => {
      if (!active) return
      // A failed refresh must not erase a good answer: only a real inventory
      // replaces one, while `loaded` records that the question was asked.
      setRuntimeInventory((current) => ({
        loaded: true,
        inventory: result.inventory ?? current.inventory,
      }))
      if (result.inventory) {
        window.dispatchEvent(new CustomEvent("codevalanche:runtime-inventory-changed", {
          detail: { loaded: true, inventory: result.inventory },
        }))
      }
    }
    // Warm the read-only Settings presentation cache as soon as Studio mounts.
    // Provider dispatch still resolves fresh authority through its own route.
    const cancelWarmup = scheduleCodevalancheDesktopRuntimeInventoryAfterFirstPaint(() => {
      if (!active) return
      // Lot C — C8: no timer. A wake (at most every 10 s) or a sign-in re-reads it.
      backgroundInventory = startCodevalancheDesktopRuntimeInventoryWakeRefresh({
        subscribeWake: subscribeToCodevalancheWake,
        subscribeChanges: (listener) => subscribeCodevalancheDesktopProviderRuntimeChanged(listener),
        onInventory: (result) => {
          if (result.inventory) refreshGeneration++
          keep(result)
        },
      })
      const startedGeneration = refreshGeneration
      void warmCodevalancheDesktopRuntimeInventory().then((result) => {
        if (!active || refreshGeneration !== startedGeneration) return
        backgroundInventory?.noteRead(result.inventory)
        keep(result)
        // The warm answer may come from a snapshot written before the user
        // installed a CLI. Only then is one fresh probe worth its cost — waiting
        // out the refresh interval would show "no agent" to someone who has one.
        const warmed = selectCodevalancheStudioStartHarness({ inventory: result.inventory, loaded: true })
        if (!active || warmed.state === "detected") return
        const refreshStartedGeneration = refreshGeneration
        void backgroundInventory?.refresh().then((refreshed) => {
          if (refreshGeneration === refreshStartedGeneration) keep(refreshed)
        })
      })
    })
    return () => {
      active = false
      cancelWarmup()
      backgroundInventory?.stop()
    }
  }, [])

  return runtimeInventory
}
