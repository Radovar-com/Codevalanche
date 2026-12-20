"use client"

import { useLayoutEffect, useRef } from "react"
import type { CodevalancheDesktopHostUserBrowserEvent as BrowserEvent } from "@/lib/desktop/host-contract/codevalancheDesktopHostUserBrowserSchemas"
import { readAnnotationMeasurements, type AnnotationMeasurements } from "@/lib/codevalanche/workspace/pageAnnotationRecheck.ts"

export type MeasurementPage = {
  recheckScope?: string
  tabId: string
  url: string
  evalScript(tab: string, script: string): Promise<{ ok: boolean }>
  onUserBrowserEvent(listener: (event: BrowserEvent) => void): () => void
}

export type MeasurementResult = AnnotationMeasurements | "waiting" | "failed" | null

/** One request at a time, bound to the current document and its inspector ticket. */
export function usePageAnnotationMeasurement(page: MeasurementPage) {
  const pending = useRef<(() => void) | null>(null)
  useLayoutEffect(() => () => pending.current?.(), [])
  function measure(build: (ticket: string) => string | null, count: number, receive: (result: MeasurementResult) => void) {
    if (pending.current) return
    const ticket = crypto.randomUUID()
    const script = build(ticket)
    if (!script) return
    receive("waiting")
    function finish(answer: AnnotationMeasurements | "failed") {
      if (pending.current !== cancel) return
      cancel()
      receive(answer)
    }
    const timer = setTimeout(() => finish("failed"), 4000)
    const detach = page.onUserBrowserEvent(event => {
      if (event.tabId !== page.tabId || pending.current !== cancel) return
      if (event.type === "loadStarted" || event.type === "loadFinished" || event.type === "sameDocumentNavigation" || event.type === "closed") {
        cancel()
        receive(null)
        return
      }
      if (event.type !== "inspector") return
      const result = readAnnotationMeasurements(event.payload, ticket, count)
      if (result) finish(result)
    })
    function cancel() {
      pending.current = null
      clearTimeout(timer)
      detach()
    }
    pending.current = cancel
    void page.evalScript(page.tabId, script).then(result => { if (!result.ok) finish("failed") }, () => finish("failed"))
  }
  return { measure, cancel: () => pending.current?.() }
}
