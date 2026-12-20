"use client"

import { useEffect } from "react"
import { getCodevalancheSessionSnapshot } from "@/lib/codevalanche/session/codevalancheSessionStore"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"
import {
  CODEVALANCHE_STUDIO_PAGE_HEARTBEAT_EVERY_MS,
  createCodevalancheStudioPageHeartbeat,
  describeCodevalancheStudioPressTarget,
  listenCodevalancheStudioVoiceReads,
  readCodevalancheDesktopPageHeartbeat,
} from "./codevalancheStudioPageHeartbeatModel"

/** Tells the shell every few seconds what the page is doing; renders nothing. See the model. */
export function CodevalancheStudioPageHeartbeat() {
  useEffect(() => {
    const initialDoor = readCodevalancheDesktopPageHeartbeat()
    if (!initialDoor) return
    let door = initialDoor
    let reconnect = false
    const retryNextBeat = () => { reconnect = true }
    const heartbeat = createCodevalancheStudioPageHeartbeat({
      now: () => performance.now(),
      route: () => window.location.pathname,
      visible: () => document.visibilityState === "visible",
      session: () => getCodevalancheSessionSnapshot().status ?? null,
      heapBytes: () => {
        const memory = (performance as Performance & { memory?: { usedJSHeapSize?: number } }).memory
        return typeof memory?.usedJSHeapSize === "number" ? memory.usedJSHeapSize : null
      },
      domNodes: () => document.getElementsByTagName("*").length,
    })
    let observer: PerformanceObserver | null = null
    try {
      observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) heartbeat.onLongTask(entry.duration)
      })
      observer.observe({ type: "longtask", buffered: false })
    } catch {
      observer = null
    }
    const onPress = (event: Event) => heartbeat.onPress(describeCodevalancheStudioPressTarget(event.target))
    window.addEventListener("pointerdown", onPress, { capture: true, passive: true })
    const stopVoiceReads = listenCodevalancheStudioVoiceReads(heartbeat.onVoiceRead)
    const send = () => {
      try {
        // Never replay a note or retain the rejection. Refresh the bridge on the normal clock.
        if (reconnect) {
          const current = readCodevalancheDesktopPageHeartbeat()
          if (!current) return
          door = current
          reconnect = false
        }
        const note = heartbeat.note()
        const named = (window as Window & { __codevalancheStudioDocument?: number }).__codevalancheStudioDocument
        if (typeof named === "number") note.document = named
        void Promise.resolve(door(note)).catch(retryNextBeat)
      } catch {
        retryNextBeat()
      }
    }
    const cancelHeartbeat = startVisibleCompletionScheduledBrowserPoll(
      send,
      CODEVALANCHE_STUDIO_PAGE_HEARTBEAT_EVERY_MS,
    )
    return () => {
      cancelHeartbeat()
      window.removeEventListener("pointerdown", onPress, { capture: true })
      observer?.disconnect()
      stopVoiceReads()
      try {
        void Promise.resolve(door({ stopped: true })).catch(() => undefined)
      } catch {
        // Best effort, like every beat.
      }
    }
  }, [])
  return null
}
