"use client"

import { Button } from "@/components/ui/button"
import { Sparkles } from "@/components/ui/icons"
import { useCallback, useEffect, useState } from "react"

import {
  CODEVALANCHE_ONBOARDING_WALK_STATE_EVENT,
  requestCodevalancheOnboardingWalkAt,
  type CodevalancheOnboardingWalkStateDetail,
} from "@/app/studio/_components/onboarding/CodevalancheOnboardingGate"
import { loadCodevalancheOnboardingRecord } from "@/app/studio/_components/onboarding/codevalancheOnboardingStore"
import { codevalancheRouteFetch } from "@/lib/client-runtime/codevalancheRouteRequest"
import { isCodevalancheOnboardingLinkedAccountSignedIn } from "@/lib/desktop/onboarding/codevalancheOnboardingLinkedAccounts"
import { selectCodevalancheStudioStartHarness } from "@/app/studio/_components/codevalancheStudioStartHarnessModel"
import { subscribeCodevalancheDesktopProviderRuntimeChanged } from "@/app/studio/settings/_components/codevalancheDesktopProviderRuntimeEvents"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { fetchCodevalancheDesktopRuntimeInventory } from "@/lib/desktop/codevalancheDesktopRuntimeInventoryClient"
import { shouldOfferCodevalancheOnboardingFinishSetup } from "@/lib/desktop/onboarding/codevalancheOnboardingLaunch"
import type { CodevalancheOnboardingStatus } from "@/lib/desktop/onboarding/codevalancheOnboardingProgress"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { runAfterCodevalancheStudioBootAdmission } from "@/lib/ui/codevalancheStudioBackgroundReads"
import { PLATFORM_FOCUS_RING_INSET_CLASS, PLATFORM_TRANSITION_COLORS_CLASS } from "@/lib/ui/interaction-styles"
import { cn } from "@/lib/utils"

/**
 * "Finish setup", above the account row (R3 F12, 25 Sep 2026).
 *
 * After "Set up later" the only way back into the setup guide was Settings ›
 * Setup Guide. This is the one clear way back, and it opens the guide on
 * "Connect your AI". It shows only when the guide was left unfinished AND
 * nothing on this computer can run a model yet — the same question the start
 * screen asks of the runtime inventory — so it disappears the moment an AI is
 * connected, wherever that happens. See `shouldOfferCodevalancheOnboardingFinishSetup`.
 *
 * Reads are cheap and rare: the onboarding record is the shared settings read;
 * the inventory is read only for a record the user left unfinished, after the
 * boot has admitted background reads, and again when the guide closes or a
 * provider changes.
 */
export function CodevalancheStudioSidebarSetupNotice() {
  const [isDesktop] = useState(() => typeof window !== "undefined" && readCodevalancheDesktopModeFromGlobal().enabled)
  const [status, setStatus] = useState<CodevalancheOnboardingStatus | null>(null)
  const [aiReady, setAiReady] = useState<boolean | null>(null)
  const [walkOpen, setWalkOpen] = useState(false)
  const [revision, setRevision] = useState(0)
  const reread = useCallback(() => setRevision((current) => current + 1), [])

  useEffect(() => {
    const onWalkState = (event: Event) => {
      const open = (event as CustomEvent<CodevalancheOnboardingWalkStateDetail | null>).detail?.open === true
      setWalkOpen(open)
      if (!open) reread()
    }
    window.addEventListener(CODEVALANCHE_ONBOARDING_WALK_STATE_EVENT, onWalkState)
    window.addEventListener("codevalanche-desktop-settings-changed", reread)
    const unsubscribeRuntime = subscribeCodevalancheDesktopProviderRuntimeChanged(reread)
    return () => {
      window.removeEventListener(CODEVALANCHE_ONBOARDING_WALK_STATE_EVENT, onWalkState)
      window.removeEventListener("codevalanche-desktop-settings-changed", reread)
      unsubscribeRuntime()
    }
  }, [reread])

  useEffect(() => {
    if (!isDesktop) return
    const controller = new AbortController()
    void (async () => {
      const record = await loadCodevalancheOnboardingRecord()
      if (controller.signal.aborted) return
      const nextStatus = record.ok ? record.onboarding.progress.status : null
      setStatus(nextStatus)
      if (nextStatus !== "dismissed" && nextStatus !== "in_progress") return
      try {
        const result = await runAfterCodevalancheStudioBootAdmission(
          () => fetchCodevalancheDesktopRuntimeInventory({ refresh: false }),
          controller.signal,
        )
        if (controller.signal.aborted) return
        if (!result.ok || !result.inventory) {
          setAiReady(null)
          return
        }
        const selection = selectCodevalancheStudioStartHarness({ inventory: result.inventory, loaded: true })
        if (selection.state === "detected" || selection.state === "connection") {
          setAiReady(true)
          return
        }
        // An account linked inside Codevalanche has a sign-in the inventory does not look at.
        const linked = await Promise.all((selection.state === "none" ? selection.found : []).map((found) =>
          (found.harnessId === "claude-code" || found.harnessId === "codex")
            && isCodevalancheOnboardingLinkedAccountSignedIn(found.harnessId, async (path, init) =>
              (await codevalancheRouteFetch(path, { cache: "no-store", ...init, signal: controller.signal })).json())))
        if (!controller.signal.aborted) setAiReady(linked.includes(true))
      } catch {
        if (!controller.signal.aborted) setAiReady(null)
      }
    })()
    return () => controller.abort()
  }, [isDesktop, revision])

  if (!shouldOfferCodevalancheOnboardingFinishSetup({ isDesktop, walkOpen, status, aiReady })) return null

  return (
    <Button variant="native" size="unstyled"
      type="button"
      data-testid="codevalanche-sidebar-finish-setup"
      onClick={() => requestCodevalancheOnboardingWalkAt("models")}
      title={studioT("studio.onboarding.finishSetupHint")}
      className={cn(
        "mx-1 mb-1 flex h-8 w-[calc(100%-0.5rem)] min-w-0 items-center gap-2 rounded-[var(--ui-radius-sm)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-2 text-left text-platform-label font-medium text-[var(--cv-fg)] ui-hover-surface",
        PLATFORM_TRANSITION_COLORS_CLASS,
        PLATFORM_FOCUS_RING_INSET_CLASS,
      )}
    >
      <Sparkles aria-hidden className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-warning)]" />
      <span className="min-w-0 truncate">{studioT("studio.onboarding.finishSetup")}</span>
    </Button>
  )
}
