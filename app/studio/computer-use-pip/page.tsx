"use client"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useEffect, useRef, useState } from "react"
import { CodevalancheComputerUsePipSurface } from "@/app/studio/_components/CodevalancheComputerUsePipSurface"

import {
  createComputerUsePipReader,
  formatComputerUsePipCaptureAge,
  requestComputerUsePipStop,
  startComputerUsePipPolling,
  type ComputerUsePipPreview,
} from "./computerUsePipPolling"

export default function CodevalancheComputerUsePipPage() {
  const [preview, setPreview] = useState<ComputerUsePipPreview | null>(null)
  const [status, setStatus] = useState(() => studioT("studio.computerUsePip.waiting"))
  // #199: after a Stop that failed, the 5 s read keeps the screenshot fresh but
  // does not paint "latest screenshot" over "did not stop" -- until a Stop
  // succeeds or the sidecar says the session ended.
  const [readAtMs, setReadAtMs] = useState(Date.now)
  const stopFailedRef = useRef(false)
  const stoppingRef = useRef(false)
  const confirmStopRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    let generation = 0
    let sessionId: string | undefined
    let stopped = false
    const reader = createComputerUsePipReader()
    // Lot E — E2: at most one read every 5 s while the session is active, none
    // while hidden or after it ended, one at once when the window comes back
    // (`computerUsePipPolling.ts`). RETIRED HERE: a read every 0.9 s, forever.
    const poll = () => startComputerUsePipPolling({
      waitForWake: stopped,
      read: async (signal) => {
        const started = generation
        const reading = await reader.read(signal)
        if (started !== generation) return "ended"
        if (stopped) {
          // A wake alone cannot undo a confirmed Stop. A new session may
          // legitimately use the same window, so compare sessions, not targets.
          if (reading.outcome !== "active") return reading.outcome
          if (!reading.authority || !["active", "yielded"].includes(reading.authority.appliedState)
            || !reading.preview.sessionId || reading.preview.sessionId === sessionId) return "unavailable"
          stopped = false
        }
        setReadAtMs(Date.now())
        if (reading.outcome === "active") {
          sessionId = reading.preview.sessionId
          setPreview(reading.preview)
          // Not live video: the screenshot the agent took most recently (CU-15).
          if (!stopFailedRef.current) setStatus(studioT(reading.authority && !["active", "yielded"].includes(reading.authority.appliedState)
            ? "studio.computerUsePip.observationUnavailable" : "studio.computerUsePip.latestScreenshot"))
        } else if (reading.outcome === "ended") {
          stopFailedRef.current = false
          setStatus(studioT("studio.computerUsePip.noLongerActive"))
          setPreview(null)
        } else if (!stopFailedRef.current) {
          setStatus(studioT(reading.authority?.appliedState === "starting"
            ? "studio.computerUsePip.waiting" : "studio.computerUsePip.observationUnavailable"))
        }
        return reading.outcome
      },
    })
    let stopPolling = poll()
    confirmStopRef.current = () => {
      generation++
      stopped = true
      stopPolling()
      reader.invalidate()
      // A slow transport may ignore abort. Its pending read must not own
      // the wake that brings the next session into view.
      stopPolling = poll()
    }
    return () => {
      generation++
      confirmStopRef.current = null
      reader.dispose()
      stopPolling()
    }
  }, [])

  // #199: "Stopped" only on a confirmed stop (`requestComputerUsePipStop`).
  // RETIRED HERE: the answer was ignored, the screenshot cleared and "Stopped"
  // shown even when the sidecar refused or never answered.
  async function stop() {
    if (stoppingRef.current) return
    stoppingRef.current = true
    const outcome = await requestComputerUsePipStop()
    stoppingRef.current = false
    if (outcome === "stopped") {
      confirmStopRef.current?.()
      stopFailedRef.current = false
      setPreview(null)
      setStatus(studioT("studio.computerUsePip.stopped"))
      return
    }
    // The session may still be running: keep its screenshot, say so, and
    // leave Stop where it is to try again.
    stopFailedRef.current = true
    setStatus(studioT("studio.computerUse.stopFailed"))
  }

  const captureAge = formatComputerUsePipCaptureAge(preview?.capturedAtMs, readAtMs)

  return (
    <main className="h-screen">
      <CodevalancheComputerUsePipSurface preview={preview} status={status} captureAge={captureAge} onStop={() => void stop()} />
    </main>
  )
}
