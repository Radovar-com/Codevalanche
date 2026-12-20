"use client"

import { useRef, useState } from "react"

import { ComputerUseStopBar } from "@/components/ui/computer-use-presence"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"

import { requestComputerUsePipStop } from "../computer-use-pip/computerUsePipPolling"
import { useTransparentPresenceWindow } from "./presenceWindow"

/**
 * CU-PRESENCE-26n: the pill at the top of the screen while an agent controls
 * the computer. Esc already stops it anywhere (the native input monitor); this
 * is the button. The shell hides the window once control ends, so the page
 * itself reads nothing.
 */
export default function CodevalancheComputerUseBarPage() {
  useTransparentPresenceWindow()
  const [error, setError] = useState<string | null>(null)
  const stopping = useRef(false)

  async function stop() {
    if (stopping.current) return
    stopping.current = true
    const outcome = await requestComputerUsePipStop()
    stopping.current = false
    setError(outcome === "stopped" ? null : studioT("studio.computerUse.stopFailed"))
  }

  return (
    <main className="flex h-screen items-start justify-center pt-1">
      <ComputerUseStopBar
        label={studioT("studio.computerUsePresence.using")}
        escapeKey={studioT("studio.computerUsePresence.escapeKey")}
        stopLabel={studioT("studio.core.runningStop")}
        error={error}
        onStop={() => void stop()}
      />
    </main>
  )
}
