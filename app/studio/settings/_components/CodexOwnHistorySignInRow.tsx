"use client"

import { useEffect, useState } from "react"
import { CodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"

import { Button } from "@/components/ui/button"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { observeStateWithQuietFallback } from "@/lib/desktop/notifications/observeStateWithQuietFallback"
import { SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"
import { readSignInCommand } from "../../../../lib/generated/contracts/cli-account-display.ts"
import { historyDisplay } from "../../../../lib/generated/contracts/workspace-routes/history-display.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

const CODEX_HISTORY_SEPARATION_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/codex/history-separation")
const CODEX_OWN_HISTORY_ROW_TEST_ID = "codevalanche-codex-own-history"
const CODEX_AUTH_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/codex/auth")
const CONFIRMATION_FALLBACK_MS = 3_000
const CONFIRMATION_WINDOW_MS = 5 * 60_000

// Older hosts did not send needsSignIn. Keep the three original flags mandatory.
const historyNotice = historyDisplay.partial({ needsSignIn: true })

type RowFetch = (input: string, init?: RequestInit) => Promise<Response>
const defaultFetch: RowFetch = (url, init) => requestCodevalancheRoute(url, { ...init, credentials: "same-origin" })

/** Shown exactly while Codevalanche still shares Codex's history and has no own sign-in. */
async function needsSignIn(fetchImpl: RowFetch, signal: AbortSignal): Promise<boolean | null> {
  const response = await fetchImpl(CODEX_HISTORY_SEPARATION_ENDPOINT, { method: "GET", cache: "no-store", signal })
  if (!response.ok) return null
  const body = historyNotice.safeParse(await response.json()).data
  if (!body) return null
  return body.needsSignIn !== false && !body.separated && !body.ownSignIn && !body.sharedChosen
}

/**
 * Settings > AI Providers > Codex (owner, 31 Oct 2026): Codevalanche keeps its
 * own Codex history apart from the Codex app by default, with no switch. That
 * needs Codevalanche's own official Codex sign-in, once; until then it keeps
 * working on the shared one and nobody is signed out. This row offers that one
 * sign-in and disappears as soon as it is done.
 */
export function CodexOwnHistorySignInRow(input: { readonly fetchImpl?: RowFetch } = {}) {
  const fetchImpl = input.fetchImpl ?? defaultFetch
  const [visible, setVisible] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const read = new AbortController()
    void needsSignIn(fetchImpl, read.signal).then(show => { if (!read.signal.aborted && show !== null) setVisible(show) }).catch(() => { /* no answer, no row */ })
    return () => { read.abort() }
  }, [fetchImpl])

  useEffect(() => {
    if (!waiting) return
    let active = true
    let deadlineReached = false
    const observer = observeStateWithQuietFallback("codex-sign-in", async (signal) => {
      const finalRead = deadlineReached
      try {
        const show = await needsSignIn(fetchImpl, signal)
        if (signal.aborted || show !== false) return
        setVisible(false)
        setWaiting(false)
      } finally {
        if (finalRead && active) setWaiting(false)
      }
    }, CONFIRMATION_FALLBACK_MS, () => !deadlineReached)
    const deadline = setTimeout(() => {
      deadlineReached = true
      observer.refresh()
    }, CONFIRMATION_WINDOW_MS)
    return () => { active = false; observer.release(); clearTimeout(deadline) }
  }, [waiting, fetchImpl])

  if (!visible) return null

  async function signIn() {
    setFailed(false)
    const authWindow = typeof window !== "undefined" ? window.open("about:blank", "_blank") : null
    try {
      const response = await fetchImpl(CODEX_AUTH_ENDPOINT, {
        method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", body: JSON.stringify({ action: "login" }),
      })
      const body = readSignInCommand(await response.json().catch(() => null))
      if (!response.ok || body.ok === false) throw new CodevalancheSettingsError("codex_sign_in_unavailable")
      const authUrl = body.authUrl && /^https:\/\/auth\.openai\.com\/oauth\/authorize\?/.test(body.authUrl) ? body.authUrl : null
      if (authUrl && authWindow) authWindow.location.href = authUrl
      else if (authUrl) window.open(authUrl, "_blank", "noopener,noreferrer")
      else authWindow?.close()
      setWaiting(true)
    } catch {
      authWindow?.close()
      setFailed(true)
    }
  }

  return (
    <section className="min-w-0 rounded-cv-panel border border-[var(--cv-border)] px-4 py-3" aria-label={settingsT("settings.codexOwnHistory.title")} data-testid={CODEX_OWN_HISTORY_ROW_TEST_ID}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className={SETTINGS_ROW_LABEL_CLASS}>{settingsT("settings.codexOwnHistory.title")}</div>
          <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{settingsT("settings.codexOwnHistory.description")}</p>
          {waiting ? <p className={SETTINGS_ROW_DESCRIPTION_CLASS} role="status">{settingsT("settings.codexOwnHistory.waiting")}</p> : null}
          {failed && !waiting ? <p className={SETTINGS_ROW_DESCRIPTION_CLASS} role="alert">{settingsT("settings.codexOwnHistory.failed")}</p> : null}
        </div>
        {!waiting ? (
          <Button type="button" size="sm" className="shrink-0 rounded-cv-control" onClick={() => void signIn()}>
            {settingsT("settings.codexOwnHistory.signIn")}
          </Button>
        ) : null}
      </div>
    </section>
  )
}
