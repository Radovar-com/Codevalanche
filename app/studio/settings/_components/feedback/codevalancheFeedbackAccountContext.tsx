"use client"

import { codevalancheRouteFetch } from "@/lib/client-runtime/codevalancheRouteRequest"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { readDesktopAccountSignalContext, isDesktopAccountSignalContextCurrent, type DesktopAccountSignalContextResult } from "@/lib/codevalanche/session/codevalancheDesktopAccountSignalsClient.ts"

type Result = DesktopAccountSignalContextResult | { readonly state: "loading" }

/** One explicit retry per gesture; late results never cross an account generation. */
export function useCodevalancheFeedbackAccountContext(input: { eligible: boolean; userId: string | null; identityKey: string }) {
  const [revision, setRevision] = useState(0)
  const [value, setValue] = useState<{ key: string; result: Result }>({ key: "", result: { state: "loading" } })
  useEffect(() => {
    if (!input.eligible || !input.userId) return
    let active = true
    setValue({ key: input.identityKey, result: { state: "loading" } })
    void readDesktopAccountSignalContext(input.userId, codevalancheRouteFetch, { detailed: true }).then((result) => {
      if (active) setValue({ key: input.identityKey, result })
    })
    return () => { active = false }
  }, [input.eligible, input.userId, input.identityKey, revision])
  const result: Result = value.key === input.identityKey ? value.result : { state: "loading" }
  const context = input.eligible && result.state === "ready" && isDesktopAccountSignalContextCurrent(result.context) ? result.context : null
  const state = result.state === "ready" && !context ? "auth-refused" : result.state
  return { context, state, retry: () => { if (state === "retryable") setRevision((previous) => previous + 1) } }
}

/** The same words for the status line and for a Submit pressed before the account context is ready. */
export function codevalancheFeedbackAccountContextStatusKey(state: Result["state"]) {
  return state === "loading" ? "common.loading" as const
    : state === "retryable" ? "settings.feedback.contextRetryable" as const
    : state === "auth-refused" || state === "stale" ? "settings.feedback.contextSignInRequired" as const
    : "settings.feedback.sendUnavailable" as const
}

export function CodevalancheFeedbackAccountContextStatus(input: { state: Result["state"]; onRetry: () => void }) {
  const key = codevalancheFeedbackAccountContextStatusKey(input.state)
  return <div className="space-y-2">
    <p role="status" className="text-xs text-[var(--cv-fg-secondary)]">{settingsT(key)}</p>
    {input.state === "retryable" ? <Button type="button" variant="outline" onClick={input.onRetry}>{settingsT("common.retry")}</Button> : null}
  </div>
}
