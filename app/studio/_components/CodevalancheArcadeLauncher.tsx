"use client"

import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useState } from "react"
import type { ArcadeAction } from "@/components/arcade/Arcade.tsx"
import { PanelErrorBoundary } from "@/components/ui/panel-error-boundary"
import { showToast } from "@/components/ui/toast"
import { accountUserIdOf } from "@/lib/codevalanche/session/codevalancheAccountSession.ts"
import { useCodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession.ts"
import { codevalancheDesktopAccountProfileScope } from "@/lib/desktop/settings/index.ts"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"

import { bindArcadeEntry, takeArcadeWorkshopRequest, useArcadeWorkshopRequest } from "./codevalancheArcadeEntry.ts"
import { closeCodevalancheStudioHomeBoard, showCodevalancheStudioHomeBoard, useCodevalancheStudioHomeBoardPresses, useCodevalancheStudioHomeBoards } from "./codevalancheStudioHomeBoardsStore.ts"
import { useCodevalancheStudioNewBarEnabled } from "./useCodevalancheStudioNewBarEnabled.ts"

const ArcadeBridge = lazy(() => import("./CodevalancheArcadeBridge"))

export const CodevalancheArcadeLauncher = memo(function CodevalancheArcadeLauncher() {
  const { session, authorized, isLoading, sessionGeneration } = useCodevalancheSession()
  if (!authorized || isLoading || !session) return null

  // An account can open Guest's projects. Use the profile owner, as in Settings.
  // Never let an incomplete owner or a truncated profile key alias another player.
  const owner = accountUserIdOf(session)
  const tenant = session.accountTenantId ?? session.tenantId
  if ((session.accountUserId === undefined) !== (session.accountTenantId === undefined)
    || typeof owner !== "string" || !owner.trim() || owner.length > 140
    || typeof tenant !== "string" || !tenant.trim() || tenant.length > 140) return null

  const profileKey = codevalancheDesktopAccountProfileScope(session)
  // Reset even when React batches A -> B -> A into one render. Only the
  // profile key persists across visits, never an open window or consent.
  return <ArcadeVisit key={JSON.stringify([profileKey, sessionGeneration, session.identitySource, session.sourceVersion])}
    profileKey={profileKey} />
})

const ArcadeVisit = memo(function ArcadeVisit({ profileKey }: { profileKey: string }) {
  const { t } = useCodevalancheStudioLocalization()
  const paged = useCodevalancheStudioNewBarEnabled()
  const onBoard = useCodevalancheStudioHomeBoards().board === "arcade" && paged
  const boardPresses = useCodevalancheStudioHomeBoardPresses("arcade")
  const [windowPresses, press] = useState(0)
  // What Arcade was opened for; null while nothing of it is on screen. A game
  // kept in the corner and a workshop beside a chat outlive the page.
  const [visit, setVisit] = useState<ArcadeAction | null>(null)
  const open = visit !== null || onBoard
  useEffect(() => { if (onBoard) setVisit(now => now ?? {}) }, [onBoard])
  const close = useCallback(() => setVisit(null), [])
  useLayoutEffect(() => bindArcadeEntry({
    open: () => {
      if (paged) showCodevalancheStudioHomeBoard("arcade")
      else { setVisit({}); press(n => n + 1) }
    },
    startBreak: open ? undefined : () => setVisit({ short: true }),
    play: message => setVisit({ message }),
  }), [paged, open])
  const request = useArcadeWorkshopRequest()
  useEffect(() => {
    if (request && takeArcadeWorkshopRequest(request))
      setVisit({ workshop: { conversation: JSON.stringify([request.workspaceId, request.conversationId]), template: request.template } })
  }, [request])
  if (!open) return null
  return <PanelErrorBoundary name="arcade" message={t("studio.core.panelCouldNotBeDisplayed")}
    retryLabel={t("studio.core.tryAgain")} onError={() => {
      close()
      if (onBoard) closeCodevalancheStudioHomeBoard()
      showToast({ kind: "error", message: t("studio.core.panelCouldNotBeDisplayed") })
    }}>
    <Suspense fallback={null}>
      <ArcadeBridge action={visit ?? undefined} profileKey={profileKey} board={paged ? onBoard : null}
        presses={paged ? boardPresses : windowPresses} onClose={close} />
    </Suspense>
  </PanelErrorBoundary>
})
