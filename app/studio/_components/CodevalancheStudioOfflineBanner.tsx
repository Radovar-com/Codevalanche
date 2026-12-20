"use client"

import { useEffect, useState } from "react"
import {
  formatCodevalancheStudioDateTime,
  translateCodevalancheStudio as studioT,
} from "@/lib/localization/codevalancheStudioLocalization"
import { useCodevalancheSessionSelector } from "@/lib/codevalanche/session/useCodevalancheSession.ts"
import {
  CODEVALANCHE_STUDIO_OFFLINE_BANNER_SETTLE_MS,
  CODEVALANCHE_STUDIO_SESSION_UNCONFIRMED_BANNER_SETTLE_MS,
  decideCodevalancheStudioOfflineGraceExpiry,
  decideCodevalancheStudioSessionBanner,
  isCodevalancheStudioSessionUnconfirmed,
} from "./codevalancheStudioSessionBannerModel.ts"

type CodevalancheAccountOfflineState = {
  offline?: { active?: boolean; graceUntil?: string | null; lastOnlineAuthAt?: string | null } | null
}

type CodevalancheDesktopOfflineBridge = {
  codevalancheDesktop?: {
    accountAuth?: {
      getState: () => Promise<{ ok?: boolean; state?: CodevalancheAccountOfflineState }>
      onState: (callback: (state: CodevalancheAccountOfflineState) => void) => () => void
    }
  }
}

function formatLastVerified(iso: string | null | undefined): string | null {
  if (!iso) return null
  const parsed = Date.parse(iso)
  if (!Number.isFinite(parsed)) return null
  return formatCodevalancheStudioDateTime(parsed)
}

/**
 * The login dialog disappears once a session exists, so it cannot be where a
 * user learns they are running on a cached identity. This banner lives in
 * Studio and stays visible for the whole offline-grace window.
 *
 * IT NOW ALSO CARRIES THE REVALIDATION STATE (plan box 2b). The requirement is
 * that the UI may keep the known identity while the session cannot be
 * confirmed, WITHOUT that identity reading as permitted access. Keeping the
 * account name on screen and saying nothing is exactly the silent half of that
 * — the account card and the sidebar looked signed in while every protected
 * route was answering 503. This is the surface that already exists for "your
 * identity is not being confirmed right now", so it says so rather than a
 * second banner being invented next to it.
 *
 * The offline-grace line wins when both apply: grace is an operator-approved
 * window with its own rules and its own expiry, and it is the more specific
 * statement.
 */
export function CodevalancheStudioOfflineBanner() {
  const [offline, setOffline] = useState<CodevalancheAccountOfflineState["offline"]>(null)
  // One field of the shared lifecycle, so this banner re-renders on a status
  // change and not on every session read.
  const sessionStatus = useCodevalancheSessionSelector((snapshot) => snapshot.status)

  useEffect(() => {
    const accountAuth = typeof window !== "undefined"
      ? (window as Window & CodevalancheDesktopOfflineBridge).codevalancheDesktop?.accountAuth
      : undefined
    if (!accountAuth) return

    let live = true
    let receivedEvent = false
    const apply = (state: CodevalancheAccountOfflineState) => {
      if (live) setOffline(state.offline ?? null)
    }
    const unsubscribe = accountAuth.onState((state) => {
      receivedEvent = true
      apply(state)
    })
    void accountAuth.getState()
      .then((result) => {
        if (!receivedEvent && result?.ok && result.state) apply(result.state)
      })
      .catch(() => {})
    return () => {
      live = false
      unsubscribe()
    }
  }, [])

  // #12: the clock starts when an offline frame is first seen and stops when
  // one without it arrives; the boot's staged frame is replaced well inside it.
  const offlineGraceActive = offline?.active === true
  const [offlineGraceSettled, setOfflineGraceSettled] = useState(false)
  useEffect(() => {
    if (!offlineGraceActive) return
    const timer = window.setTimeout(() => setOfflineGraceSettled(true), CODEVALANCHE_STUDIO_OFFLINE_BANNER_SETTLE_MS)
    return () => {
      window.clearTimeout(timer)
      setOfflineGraceSettled(false)
    }
  }, [offlineGraceActive])

  // UPF 1.4: the window is finite, so the strip names its end and warns in the
  // last days. One timer to the next moment the sentence changes (the warning,
  // then the end), never a polling loop; it is dropped with the offline frame.
  const graceUntil = offlineGraceActive ? offline?.graceUntil ?? null : null
  const [expiryNowMs, setExpiryNowMs] = useState(() => Date.now())
  const expiry = decideCodevalancheStudioOfflineGraceExpiry({ graceUntil, nowMs: expiryNowMs })
  const nextExpiryChangeMs = expiry.kind === "until"
    ? expiry.warnAtMs
    : expiry.kind === "ending-soon" ? expiry.graceUntilMs : null
  useEffect(() => {
    setExpiryNowMs(Date.now())
  }, [graceUntil])
  useEffect(() => {
    if (nextExpiryChangeMs === null) return
    const delay = Math.min(Math.max(nextExpiryChangeMs - Date.now(), 0) + 1000, 2_147_483_647)
    const timer = window.setTimeout(() => setExpiryNowMs(Date.now()), delay)
    return () => window.clearTimeout(timer)
  }, [nextExpiryChangeMs, expiryNowMs])

  // A short unconfirmed spell (one slow read while agents run) is retried by
  // the store and settles by itself; only one that outlives the window is named.
  const sessionUnconfirmed = isCodevalancheStudioSessionUnconfirmed(sessionStatus)
  const [sessionUnconfirmedSettled, setSessionUnconfirmedSettled] = useState(false)
  useEffect(() => {
    if (!sessionUnconfirmed) return
    const timer = window.setTimeout(() => setSessionUnconfirmedSettled(true), CODEVALANCHE_STUDIO_SESSION_UNCONFIRMED_BANNER_SETTLE_MS)
    return () => {
      window.clearTimeout(timer)
      setSessionUnconfirmedSettled(false)
    }
  }, [sessionUnconfirmed])

  const line = decideCodevalancheStudioSessionBanner({
    offlineGraceActive,
    offlineGraceSettled,
    sessionStatus,
    sessionUnconfirmedSettled,
  })
  if (line === "none") return null
  if (line === "revalidating") {
    return (
      <div
        role="status"
        data-testid="studio-session-revalidating-banner"
        className="flex items-center justify-center gap-2 border-b border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-4 py-2 text-sm text-[var(--cv-fg-muted)]"
      >
        <span aria-hidden="true">•</span>
        <span>{studioT("studio.session.revalidating")}</span>
      </div>
    )
  }

  const lastVerified = formatLastVerified(offline?.lastOnlineAuthAt)
  const endingSoon = expiry.kind === "ending-soon"
  const expiryLine = expiry.kind === "none"
    ? null
    : studioT(endingSoon ? "studio.offline.graceEndingSoon" : "studio.offline.graceUntil", {
      time: formatCodevalancheStudioDateTime(expiry.graceUntilMs),
    })
  return (
    <div
      role="status"
      data-testid="studio-offline-banner"
      data-offline-grace-ending-soon={endingSoon ? "true" : undefined}
      className={`flex items-center justify-center gap-2 border-b border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-4 py-2 text-sm ${
        endingSoon ? "font-medium text-[var(--cv-warning)]" : "text-[var(--cv-fg-muted)]"
      }`}
    >
      <span aria-hidden="true">•</span>
      <span>
        {lastVerified
          ? studioT("studio.offline.summaryWithTime", { time: lastVerified })
          : studioT("studio.offline.summary")}
        {expiryLine ? ` ${expiryLine}` : null}
      </span>
    </div>
  )
}
