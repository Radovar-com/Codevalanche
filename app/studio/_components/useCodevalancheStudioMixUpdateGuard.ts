"use client"
import { createElement, useCallback, useEffect, useRef, useState } from "react"
import { CodevalancheStudioMixQuit } from "./CodevalancheStudioMixQuit"
import { readStudioMixProtection } from "./codevalancheStudioMixProtection.ts"

// Mix work the person agreed to lose in this update. The answer covers what they were
// asked about: a recording started later stops the restart again.
let agreed: ReturnType<typeof readStudioMixProtection> = null

/** Read before the countdown, at every second of it and at its end. An automatic
 * update waits for unsaved Mix work as it waits for a running task. */
export function guardMixWork<T extends { observeRestart: (version: string) => Promise<{ ok: boolean, error?: string }> }>(input: T): T {
  return { ...input, observeRestart: async (version: string) => readStudioMixProtection()?.text && !agreed?.current()
    ? { ok: false, error: "update_activity_running" } : input.observeRestart(version) }
}

/** Asks before an update the person started. The surface that offers the install draws `dialog`. */
export function useCodevalancheStudioMixUpdateGuard() {
  const [risk, setRisk] = useState("")
  const answer = useRef<((discard: boolean) => void) | null>(null)
  const settle = useCallback((yes: boolean) => answer.current?.(yes), [])
  useEffect(() => () => settle(false), [settle])
  return {
    dialog: risk ? createElement(CodevalancheStudioMixQuit, { risk, update: true, answer: settle }) : null,
    async ask() {
      agreed = null
      const seen = readStudioMixProtection()
      if (!seen?.text) return true
      const yes = await new Promise<boolean>(resolve => {
        settle(false)
        answer.current = resolve
        setRisk(seen.text)
      })
      answer.current = null
      setRisk("")
      if (yes) agreed = seen
      return yes
    },
    forget() { agreed = null },
  }
}
