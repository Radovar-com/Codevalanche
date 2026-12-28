"use client"

import { useRouter } from "next/navigation"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { useCodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession"
import { useCodevalancheWelcomeScreenShown } from "@/lib/codevalanche/session/codevalancheWelcomeScreenVisibility"
import { getCodevalancheSessionSnapshot } from "@/lib/codevalanche/session/codevalancheSessionStore.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "@/lib/codevalanche/workspace/workspaceConversationTypes"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { fetchCodevalancheDesktopSettings } from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import { resolveCodevalancheOnboardingLaunch } from "@/lib/desktop/onboarding/codevalancheOnboardingLaunch"
import {
  createDefaultCodevalancheOnboardingSettings,
  readCodevalancheOnboardingSettings,
  type CodevalancheOnboardingSettings,
} from "@/lib/desktop/onboarding/codevalancheOnboardingSettings"
import {
  isCodevalancheOnboardingSlideId,
  type CodevalancheOnboardingSlideId,
} from "@/lib/desktop/onboarding/codevalancheOnboardingSteps"
import { countCodevalancheOnboardingInstallWorkspaces } from "@/lib/desktop/onboarding/codevalancheOnboardingWorkspaces"

import { CodevalancheOnboardingOverlay } from "./CodevalancheOnboardingOverlay"
import { readLastConfirmedCodevalancheOnboardingRecord, type CodevalancheOnboardingRecordFreshness } from "./codevalancheOnboardingStore"
import { seedCodevalancheOnboardingFirstTask } from "./codevalancheOnboardingActions"
import type { CodevalancheStudioFirstRunModelBinding } from "../codevalancheStudioComposerFirstRun.ts"
import { buildStudioConversationHref } from "../codevalancheStudioConversationData.ts"
import { useCodevalancheOnboardingStudioContext } from "./useCodevalancheOnboardingStudioContext"
import {
  CODEVALANCHE_ONBOARDING_OPEN_EVENT,
  CODEVALANCHE_ONBOARDING_WALK_STATE_EVENT,
  CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT,
  type CodevalancheOnboardingOpenDetail,
  type CodevalancheOnboardingWalkStateDetail,
} from "../codevalancheStudioNavigationEvents"

export {
  CODEVALANCHE_ONBOARDING_OPEN_EVENT,
  CODEVALANCHE_ONBOARDING_WALK_STATE_EVENT,
  type CodevalancheOnboardingOpenDetail,
  type CodevalancheOnboardingWalkStateDetail,
} from "../codevalancheStudioNavigationEvents"
const CODEVALANCHE_ONBOARDING_DIAGNOSTICS_EVENT = "codevalanche-studio-open-diagnostics"

/**
 * The gate: reads the record once, asks `resolveCodevalancheOnboardingLaunch`, and
 * mounts nothing at all unless the answer is "launch".
 *
 * THE OVERLAY IS NOT RENDERED-AND-HIDDEN. A closed dialog still mounts its
 * subtree, which would mean six evidence requests — including CLI probes — on
 * every Studio load for every user who will never see this. The decision comes
 * first and the component tree comes second.
 *
 * IT TAKES NO PROPS. Everything it needs has a canonical source it can read
 * itself (see `useCodevalancheOnboardingStudioContext`), which is what lets it mount
 * from the Studio layout in one line rather than being threaded through a shell
 * three other lanes are currently rewriting.
 *
 * THE EVENT IS THE PERMANENT DOOR. Settings → Setup Guide dispatches
 * `codevalanche-studio-open-setup-guide` and the walk opens with `requested: true`,
 * which overrides every veto in the launch decision — including "already
 * walked". That is the whole point of a permanent door: it opens when the user
 * asks, not when the product thinks they need it.
 *
 * A FAILED SETTINGS READ STAYS QUIET. It resolves to
 * `settingsAuthorityState: "unavailable"`, which the launch decision already
 * answers with silence — an unreadable settings file must not produce an error
 * dialog on top of somebody's first run.
 */
export function CodevalancheOnboardingGate() {
  const [record, setRecord] = useState<CodevalancheOnboardingGateRecord | null>(null)
  const [open, setOpen] = useState(false)
  const [requested, setRequested] = useState(false)
  const [requestedSlideId, setRequestedSlideId] = useState<CodevalancheOnboardingSlideId | null>(null)
  /**
   * The user has already left the walk in THIS session.
   *
   * `close()` clears `requested`, and the launch effect below re-evaluates as
   * soon as it does. The record it evaluates is the one read once on mount, so
   * it still says "first run" however the walk was left — and the walk reopened
   * on the same frame. In the packaged app that made "Resume later" do nothing
   * at all: the PUT answered 200, the record was written, and the dialog stayed
   * up, holding `aria-hidden` over the whole studio behind it.
   *
   * A ref, not state: this must not itself trigger the effect it guards, and it
   * is deliberately not persisted — leaving the walk is a decision about this
   * session, while whether to open it again tomorrow belongs to the record.
   */
  const leftThisSession = useRef(false)
  const returnToSettings = useRef(false)
  /**
   * The project chosen in this walk and not opened yet. Without it only "Start
   * this task" opened the project: every other way out left the Studio on "No
   * folder", and the person's first message ran in a private folder instead of
   * the one they had just chosen.
   */
  const chosenProjectId = useRef<string | null>(null)
  const walkRevision = useRef(0)
  const studio = useCodevalancheOnboardingStudioContext()
  const router = useRouter()
  // The composer draft is keyed by the signed-in subject, so the first task
  // must be seeded under the same tenant and user the composer will read it
  // back for. The session is the canonical source of both.
  const { session } = useCodevalancheSession()
  // A first run also shows the Welcome. While it is up the walk stays decided
  // but unmounted: a modal under it would take the person's first click and
  // close itself (see codevalancheWelcomeScreenVisibility).
  const welcomeShown = useCodevalancheWelcomeScreenShown()

  useEffect(() => {
    let active = true
    void (async () => {
      const next = await readCodevalancheOnboardingGateRecord()
      if (active && next) setRecord(next)
    })()
    return () => { active = false }
  }, [])

  useEffect(() => {
    // The permanent door is unaffected: an explicit request opens the walk
    // whatever happened earlier in this session, which is what makes Settings →
    // Setup Guide a real destination rather than a one-shot.
    //
    // THE RECORD IS RE-READ FIRST. The walk writes its record as it goes (and,
    // since R3 F1, the moment it first opens), so the copy read at mount is
    // stale after one walk in this session. Reopening from it resumed at the
    // wrong slide and could write that stale position back over the real one.
    let active = true
    const openSetupGuide = (event: Event) => {
      walkRevision.current += 1
      const detail = (event as CustomEvent<CodevalancheOnboardingOpenDetail | null>).detail
      const slideId = detail?.slideId
      void (async () => {
        const next = await readCodevalancheOnboardingGateRecord()
        if (!active || !next) return
        setRecord(next)
        returnToSettings.current = detail?.returnToSettings === true
        leftThisSession.current = false
        setRequestedSlideId(isCodevalancheOnboardingSlideId(slideId) ? slideId : null)
        setRequested(true)
        setOpen(true)
      })()
    }
    window.addEventListener(CODEVALANCHE_ONBOARDING_OPEN_EVENT, openSetupGuide)
    return () => {
      active = false
      window.removeEventListener(CODEVALANCHE_ONBOARDING_OPEN_EVENT, openSetupGuide)
    }
  }, [])

  useEffect(() => {
    // The project list gates the decision: opening before it lands would let a
    // slow list turn an existing install into a "first run" for one render.
    if (!record || !studio.loaded || requested || open || leftThisSession.current) return
    const decision = resolveCodevalancheOnboardingLaunch({
      progress: record.onboarding.progress,
      settingsSource: record.settingsSource,
      settingsAuthorityState: record.authority,
      // R3 F1: the reserved Tasks space the shell creates at first paint is
      // not evidence of use, and counting it vetoed the first run whenever
      // its POST landed before this read.
      workspaceCount: countCodevalancheOnboardingInstallWorkspaces(studio.workspaces),
      configuredProviderCount: record.configuredProviderCount,
      isDesktop: readCodevalancheDesktopModeFromGlobal().enabled,
    })
    if (decision.kind === "launch") setOpen(true)
  }, [record, studio.loaded, studio.workspaces, requested, open])

  const evidenceContext = useMemo(() => ({
    workspaces: studio.workspaces,
    selectedWorkspaceId: studio.selectedWorkspaceId,
    // Pending changes belong to the composer, which this feature does not reach
    // into. Zero is the honest reading here, and it only ever makes the
    // first-task check MORE conservative - the satisfied arm needs a real
    // review decision, never a pending count.
    changedFileCount: 0,
  }), [studio.workspaces, studio.selectedWorkspaceId])

  useEffect(() => {
    window.dispatchEvent(new CustomEvent<CodevalancheOnboardingWalkStateDetail>(
      CODEVALANCHE_ONBOARDING_WALK_STATE_EVENT, { detail: { open } },
    ))
  }, [open])

  const openProjectDraft = useCallback((workspaceId: string) => {
    chosenProjectId.current = null
    router.push(buildStudioConversationHref(workspaceId, DRAFT_WORKSPACE_CONVERSATION_ID))
    // The workspace list is server-rendered; it has to include the project the
    // walk just registered.
    router.refresh()
  }, [router])

  const close = useCallback((reason: "finished" | "resume_later" | "settings_target") => {
    walkRevision.current += 1
    leftThisSession.current = true
    if (chosenProjectId.current) openProjectDraft(chosenProjectId.current)
    setOpen(false)
    setRequested(false)
    setRequestedSlideId(null)
    if (returnToSettings.current && reason === "resume_later") {
      window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT, {
        detail: { section: "setupGuide" },
      }))
    }
    returnToSettings.current = false
  }, [openProjectDraft])

  /**
   * The first task: seed the composer's own draft channel, then navigate to
   * the draft conversation of that project — the same two moves the start
   * screen makes for a standalone task. Returns false when the draft could not
   * be kept, and the walk stays open with the reason.
   */
  const runFirstTask = useCallback(async (task: { readonly workspaceId: string; readonly prompt: string; readonly modelBinding: CodevalancheStudioFirstRunModelBinding; readonly isCurrent: () => boolean }) => {
    if (!session || studio.selectedWorkspaceId !== task.workspaceId) return false
    const revision = walkRevision.current
    const search = window.location.search
    const generation = getCodevalancheSessionSnapshot().sessionGeneration
    const seeded = await seedCodevalancheOnboardingFirstTask({
      subject: { tenantId: session.tenantId, userId: session.userId },
      workspaceId: task.workspaceId,
      prompt: task.prompt,
      modelBinding: task.modelBinding,
      isCurrent: () => task.isCurrent() && walkRevision.current === revision && window.location.search === search
        && getCodevalancheSessionSnapshot().sessionGeneration === generation,
    })
    if (!seeded.ok) return false
    openProjectDraft(task.workspaceId)
    return true
  }, [openProjectDraft, session, studio.selectedWorkspaceId])

  const projectRegistered = useCallback((workspace: { readonly id: string; readonly name: string; readonly rootDir: string }) => {
    walkRevision.current += 1
    studio.adopt(workspace)
    chosenProjectId.current = workspace.id
    // The sidebar's project list is server-rendered; a refresh shows the new
    // row without leaving the page the user is on.
    router.refresh()
  }, [router, studio])

  if (!open || !record || welcomeShown) return null

  return (
    <CodevalancheOnboardingOverlay
      open
      initialProgress={record.onboarding.progress}
      initialSlideId={requestedSlideId}
      onboardingSettings={record.onboarding}
      onboardingRecordState={record.freshness}
      onboardingRecordObservedAt={record.observedAt}
      evidenceContext={evidenceContext}
      onClose={close}
      onProjectRegistered={projectRegistered}
      onRunFirstTask={runFirstTask}
      onOpenDiagnostics={() => {
        window.dispatchEvent(new CustomEvent(CODEVALANCHE_ONBOARDING_DIAGNOSTICS_EVENT))
        window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT, {
          detail: { section: "about" },
        }))
      }}
    />
  )
}

type CodevalancheOnboardingGateRecord = {
  readonly onboarding: CodevalancheOnboardingSettings
  readonly freshness: CodevalancheOnboardingRecordFreshness
  readonly observedAt: string | null
  readonly settingsSource: "file" | "default"
  readonly authority: "settings_file" | "first_run_defaults" | "unavailable"
  readonly configuredProviderCount: number
}

async function readCodevalancheOnboardingGateRecord(): Promise<CodevalancheOnboardingGateRecord | null> {
  const before = getCodevalancheSessionSnapshot()
  const sessionKey = JSON.stringify([before.sessionGeneration, before.session?.tenantId ?? null, before.session?.userId ?? null])
  const result = await fetchCodevalancheDesktopSettings()
  const after = getCodevalancheSessionSnapshot()
  if (sessionKey !== JSON.stringify([after.sessionGeneration, after.session?.tenantId ?? null, after.session?.userId ?? null])) {
    return null
  }
  const confirmed = result.ok ? null : readLastConfirmedCodevalancheOnboardingRecord()
  return {
    onboarding: result.ok
      ? readCodevalancheOnboardingSettings(result.settings)
      : confirmed?.onboarding ?? createDefaultCodevalancheOnboardingSettings(),
    freshness: result.ok ? "observed" : confirmed ? "stale" : "unavailable",
    observedAt: result.ok ? new Date().toISOString() : confirmed?.observedAt ?? null,
    settingsSource: result.source,
    authority: result.ok
      ? (result.source === "file" ? "settings_file" : "first_run_defaults")
      : "unavailable",
    // "Configured" means the user has DONE something to a provider — stored
    // a secret, pinned a model, overridden an endpoint, enabled it by hand.
    // A provider row sitting at its shipped defaults proves nothing about
    // whether anyone has used this install, so it must not veto a genuine
    // first run.
    configuredProviderCount: result.settings.providers.filter((provider) =>
      provider.secretRef !== undefined
      || provider.baseUrlOverride !== undefined
      || provider.pinnedModelId !== undefined
      || provider.activation === "enabled").length,
  }
}

/** Opens the walk from anywhere in the Studio. Used by Settings → Setup Guide. */
export function requestCodevalancheOnboardingWalk(detail?: CodevalancheOnboardingOpenDetail): void {
  if (typeof window === "undefined") return
  if (detail?.returnToSettings) window.dispatchEvent(new CustomEvent("codevalanche-studio-close-settings"))
  window.dispatchEvent(new CustomEvent(CODEVALANCHE_ONBOARDING_OPEN_EVENT, { detail }))
}

/**
 * Opens the walk on one slide. Used by the sidebar's "Finish setup" (the
 * Models slide); the composer dispatches the same event by name.
 */
export function requestCodevalancheOnboardingWalkAt(slideId: CodevalancheOnboardingSlideId): void {
  if (typeof window === "undefined") return
  window.dispatchEvent(new CustomEvent<CodevalancheOnboardingOpenDetail>(
    CODEVALANCHE_ONBOARDING_OPEN_EVENT,
    { detail: { slideId } },
  ))
}
