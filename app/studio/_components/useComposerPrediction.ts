"use client"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { useEffect, useRef, useState } from "react"
import { composerFactsBody, composerRoute, readComposerAction } from "../../../lib/generated/contracts/workspace-routes/composer-prediction.ts"
import { PREDICTION_BUDGET_MS, type PredictionAction, type PredictionFacts } from "@/lib/ai/composerPrediction"
import { CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT } from "@/lib/desktop/settings/codevalancheDesktopSettingsReadOrder"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

export type ComposerPredictionContext = {
  scope: string
  running: boolean
  terminalKey: string | null
  facts: PredictionFacts
  blocked: boolean
}
export function useComposerPrediction(context: ComposerPredictionContext | undefined, draft: string) {
  const [suggestion, setSuggestion] = useState<{ scope: string; action: PredictionAction } | null>(null)
  const life = useRef({ scope: "", running: false, armed: false, lastTerminal: null as string | null, controller: null as AbortController | null })
  const scope = context?.scope ?? ""
  const running = context?.running ?? false
  const terminalKey = context?.terminalKey
  const blocked = context?.blocked ?? true
  const factsKey = context ? composerFactsBody(context.facts) : null
  function dismiss() {
    life.current.armed = false
    life.current.controller?.abort()
    setSuggestion(null)
  }
  useEffect(() => {
    const changed = () => {
      life.current.armed = false
      life.current.controller?.abort()
      setSuggestion(null)
    }
    window.addEventListener(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, changed)
    return () => window.removeEventListener(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, changed)
  }, [])
  useEffect(() => {
    const state = life.current
    state.controller?.abort()
    setSuggestion(null)
    if (state.scope !== scope) {
      state.scope = scope
      state.running = false
      state.armed = false
      state.lastTerminal = terminalKey ?? null
    }
    if (running && !state.running) state.armed = true
    state.running = running
    if (running) return
    if (blocked || draft !== "") { state.armed = false; return }
    if (!state.armed || !terminalKey || terminalKey === state.lastTerminal) {
      if (!state.armed) state.lastTerminal = terminalKey ?? null
      return
    }
    state.lastTerminal = terminalKey
    state.armed = false
    if (factsKey === null) return
    const controller = new AbortController()
    state.controller = controller
    const started = performance.now()
    const timer = setTimeout(() => controller.abort(), PREDICTION_BUDGET_MS)
    void readComposerAction(requestCodevalancheRoute(codevalancheRoutePath(composerRoute.path), {
      method: composerRoute.post, cache: composerRoute.cache, headers: { "content-type": composerRoute.content },
      body: factsKey, signal: controller.signal,
    })).then(payload => {
      if (!controller.signal.aborted && performance.now() - started < PREDICTION_BUDGET_MS && payload.kind === "ok") {
        setSuggestion({ scope, action: payload.action })
      }
    }).catch(() => undefined).finally(() => clearTimeout(timer))
    return () => { clearTimeout(timer); controller.abort() }
  }, [scope, running, terminalKey, blocked, draft, factsKey])
  return { action: !running && !blocked && draft === "" && suggestion?.scope === scope ? suggestion.action : null, dismiss }
}
