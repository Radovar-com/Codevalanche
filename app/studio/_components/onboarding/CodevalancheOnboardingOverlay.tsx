"use client"

import { codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useCodevalanchePhoneCompanionEnabled } from "@/app/studio/_components/useCodevalanchePhoneCompanionFeature"
import { X } from "@/components/ui/icons"

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Banner } from "@/components/ui/banner"
import { SimpleTooltip, TooltipProvider } from "@/components/ui/tooltip"
import { isCodevalancheDesktopSecureSecretsAvailable } from "@/lib/desktop/codevalancheDesktopSecretsClient"
import {
  buildCodevalancheOnboardingChecks,
} from "@/lib/desktop/onboarding/codevalancheOnboardingChecks"
import {
  resolveCodevalancheOnboardingFirstTaskPlan,
} from "@/lib/desktop/onboarding/codevalancheOnboardingFirstTask"
import {
  buildCodevalancheOnboardingImportRows,
  createEmptyCodevalancheOnboardingImportEvidence,
  type CodevalancheOnboardingImportEvidence,
} from "@/lib/desktop/onboarding/codevalancheOnboardingImport"
import {
  advanceCodevalancheOnboarding,
  beginCodevalancheOnboardingWalk,
  buildCodevalancheOnboardingView,
} from "@/lib/desktop/onboarding/codevalancheOnboardingMachine"
import {
  buildCodevalancheOnboardingModelPathRows,
  createCodevalancheOnboardingVerification,
  isCodevalancheOnboardingApiKeyRunnerInstalled,
  normalizeCodevalancheOnboardingApiKeyProviderId,
  resolveCodevalancheOnboardingModelPathStatuses,
  resolveCodevalancheOnboardingVerification,
  type CodevalancheOnboardingModelPathAction,
  type CodevalancheOnboardingModelPathId,
  type CodevalancheOnboardingVerification,
} from "@/lib/desktop/onboarding/codevalancheOnboardingModelPath"
import type { CodevalancheOnboardingProgress } from "@/lib/desktop/onboarding/codevalancheOnboardingProgress"
import { publishCodevalancheDesktopProviderRuntimeChanged } from "@/app/studio/settings/_components/codevalancheDesktopProviderRuntimeEvents"
import {
  openCodevalancheDesktopExternalWithBrowserFallback,
  resolveCodevalancheDesktopExternalHost,
} from "@/lib/desktop/codevalancheDesktopHostContract"
import {
  applyCodevalancheOnboardingModelPathChoice,
  applyCodevalancheOnboardingPrivacyAcknowledgement,
  applyCodevalancheOnboardingProgress,
  type CodevalancheOnboardingSettings,
} from "@/lib/desktop/onboarding/codevalancheOnboardingSettings"
import type { CodevalancheOnboardingSlideId } from "@/lib/desktop/onboarding/codevalancheOnboardingSteps"
import {
  buildCodevalancheOnboardingTargets,
  type CodevalancheOnboardingTarget,
} from "@/lib/desktop/onboarding/codevalancheOnboardingTargets"
import { describeCodevalancheOnboardingRecordStatus } from "@/lib/desktop/onboarding/codevalancheOnboardingRecordStatus"
import { subscribeToCodevalancheWake } from "@/lib/ui/codevalancheWakeSignal"

import { CodevalancheOnboardingCanvas } from "./CodevalancheOnboardingCanvas"
import { CodevalancheSignInLinkFallback } from "@/app/studio/settings/_components/CodevalancheSignInLinkFallback"
import { CodevalancheOnboardingSlideCard } from "./CodevalancheOnboardingCards"
import {
  subscribeToCodevalancheOnboardingCliProgress,
  type CodevalancheOnboardingInstallProgress,
} from "@/lib/desktop/onboarding/codevalancheOnboardingInstallProgress"
import {
  createCodevalancheOnboardingSampleProject,
  describeCodevalancheOnboardingDownloadStarted,
  describeCodevalancheOnboardingSignInFailure,
  openCodevalancheOnboardingSettingsTarget,
  pickCodevalancheOnboardingProjectFolder,
  probeCodevalancheOnboardingModelPath,
  readCodevalancheOnboardingImportEvidence,
  readCodevalancheOnboardingStoredSecretProviderIds,
  registerCodevalancheOnboardingWorkspace,
  runCodevalancheOnboardingImport,
  saveCodevalancheOnboardingApiKey,
  setCodevalancheOnboardingImportAutosync,
  startCodevalancheOnboardingHarnessSignIn,
  startCodevalancheOnboardingLocalModelInstall,
  type CodevalancheOnboardingWorkspaceRegistration,
} from "./codevalancheOnboardingActions"
import { mutateCodevalancheOnboardingRecord } from "./codevalancheOnboardingStore"
import { useCodevalancheOnboardingFirstTaskBinding, useCodevalancheOnboardingFirstTaskRequest } from "./useCodevalancheOnboardingFirstTaskBinding.ts"
import type { CodevalancheStudioFirstRunModelBinding } from "../codevalancheStudioComposerFirstRun.ts"
import {
  useCodevalancheOnboardingEvidence,
  type CodevalancheOnboardingEvidenceContext,
} from "./useCodevalancheOnboardingEvidence"

/**
 * The walk, as the user meets it: a dialog over a dimmed Studio, holding the
 * stage, owning the writes.
 *
 * WHY IT DOES NOT REPLACE THE STUDIO. A first-run experience that blanks the
 * application it is introducing has nothing to introduce. The Studio stays
 * visible behind a scrim, so the end of the walk arrives at something the
 * user has already been looking at rather than at a surprise.
 *
 * THE PERSIST DISCIPLINE. Progress is written on every navigation, and the
 * local state is updated FIRST so the slide moves at the speed of the click
 * rather than at the speed of a settings write. If the write then fails, the
 * banner says so and the walk continues.
 *
 * THE PROBE RUNS WHEN THE VERIFY SLIDE ARRIVES, and again on "Check again".
 * Never on a timer: a tick that could flip while the user is reading it is
 * worse than a tick they have to ask for. And never from memory: the state
 * starts at `not_run` every time the slide is shown, so a session that has
 * expired since the last walk cannot be reported as signed in.
 *
 * ESCAPE IS "RESUME LATER", NOT "CANCEL". Closing keeps the place, marks the
 * record dismissed and never re-opens uninvited. The Setup Guide in Settings
 * is the door back.
 */
export function CodevalancheOnboardingOverlay(input: {
  readonly open: boolean
  readonly initialProgress: CodevalancheOnboardingProgress
  /** Where an explicit door asked to land ("Connect an AI" → Models). */
  readonly initialSlideId?: CodevalancheOnboardingSlideId | null
  readonly onboardingSettings: CodevalancheOnboardingSettings
  readonly onboardingRecordState?: CodevalancheOnboardingEvidenceContext["onboardingRecordState"]
  readonly onboardingRecordObservedAt?: string | null
  readonly evidenceContext: Omit<CodevalancheOnboardingEvidenceContext, "onboardingSettings" | "harnessIds">
  readonly onClose: (reason: "finished" | "resume_later" | "settings_target") => void
  readonly onOpenDiagnostics: () => void
  /** A project the walk registered. The host adopts it into the Studio context. */
  readonly onProjectRegistered?: (workspace: { readonly id: string; readonly name: string; readonly rootDir: string }) => void
  /**
   * The first task, ready to send. The host seeds the composer and navigates;
   * it returns false when the prompt could not be kept, and the walk stays.
   */
  readonly onRunFirstTask?: (input: { readonly workspaceId: string; readonly prompt: string; readonly modelBinding: CodevalancheStudioFirstRunModelBinding; readonly isCurrent: () => boolean }) => Promise<boolean>
}) {
  // A COMPLETED walk reopened (Settings › Setup Guide) starts over from the
  // first slide. Measured on the installed 0.2.7006: the stored record was
  // `completed` at the last slide, so the walk opened on "Run your first task"
  // and EVERY move - Back included - closed it, because a completed record
  // stays completed through a navigation write and the close condition below
  // reads that status. A dismissed record still resumes where it stopped: that
  // is the "Resume later" promise. A FIRST opening is written at once (R3 F1):
  // see `beginCodevalancheOnboardingWalk`.
  const [opening] = useState(() => beginCodevalancheOnboardingWalk({
    progress: input.initialProgress,
    now: new Date().toISOString(),
    requestedSlideId: input.initialSlideId ?? null,
  }))
  const [progress, setProgress] = useState(opening.progress)
  const [onboardingSettings, setOnboardingSettings] = useState(input.onboardingSettings)
  const [recordFreshness, setRecordFreshness] = useState(input.onboardingRecordState ?? "observed")
  const [recordObservedAt, setRecordObservedAt] = useState(input.onboardingRecordObservedAt ?? null)
  const [persistError, setPersistError] = useState<string | null>(null)
  const [isLeaving, setIsLeaving] = useState(false)
  const [exitFailed, setExitFailed] = useState(false)
  const leavingRef = useRef(false)
  const retryExitRef = useRef<() => void>(() => {})
  const [busyTargetKind, setBusyTargetKind] = useState<string | null>(null)
  const [actionMessage, setActionMessage] = useState<string | null>(null)
  // Linux: the Codex sign-in link stays on screen (no system browser may exist).
  const [signInLink, setSignInLink] = useState<string | null>(null)
  const [preferredHarnessIds, setPreferredHarnessIds] = useState<readonly string[]>([])
  const [storedSecretProviderIds, setStoredSecretProviderIds] = useState<readonly string[] | null | "failed">(null)
  const [verification, setVerification] = useState<CodevalancheOnboardingVerification>(
    () => createCodevalancheOnboardingVerification("not_run"),
  )
  const [importEvidence, setImportEvidence] = useState<CodevalancheOnboardingImportEvidence>(createEmptyCodevalancheOnboardingImportEvidence)
  const [importBusySourceId, setImportBusySourceId] = useState<string | null>(null)
  const [importAutosyncBusy, setImportAutosyncBusy] = useState(false)
  const [sampleProjectPath, setSampleProjectPath] = useState<string | null>(null)
  const [projectBusy, setProjectBusy] = useState<"pick" | "sample" | null>(null)
  const { busy: firstTaskBusy, begin: beginFirstTask, cancel: cancelFirstTask } = useCodevalancheOnboardingFirstTaskRequest()
  const [installProgress, setInstallProgress] = useState<CodevalancheOnboardingInstallProgress | null>(null)
  const mounted = useRef(true)
  const probeToken = useRef(0)
  const acknowledgePrivacyRef = useRef<() => Promise<void>>(async () => {})

  // Set on mount as well as cleared on unmount: React StrictMode (dev) runs
  // mount -> cleanup -> mount, and a ref that is only ever cleared stayed
  // false for the whole session, so every "if (mounted.current)" guard below
  // silently dropped its state update - the import slide sat on "Looking…"
  // with the sources already fetched. Measured in the dev app, 2026-09-06.
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const harnessIds = useMemo(
    () => resolveCodevalancheOnboardingHarnessPreference(preferredHarnessIds),
    [preferredHarnessIds],
  )
  const evidenceContext = useMemo<CodevalancheOnboardingEvidenceContext>(
    () => ({ ...input.evidenceContext, harnessIds, onboardingSettings,
      onboardingRecordState: recordFreshness, onboardingRecordObservedAt: recordObservedAt }),
    [input.evidenceContext, harnessIds, onboardingSettings, recordFreshness, recordObservedAt],
  )
  const { evidence, refresh, isRefreshing } = useCodevalancheOnboardingEvidence(evidenceContext)

  useEffect(() => {
    // The evidence hook clears harnesses while each read is in flight. That
    // empty placeholder is not a new preference: ranking it back to the
    // default would change the hook's request signature and restart the read.
    if (evidence.providers.state !== "read") return
    const next = rankCodevalancheOnboardingHarnesses(evidence.providers.harnesses)
    setPreferredHarnessIds((current) =>
      current.length === next.length && current.every((id, index) => id === next[index])
        ? current
        : next)
  }, [evidence.providers.state, evidence.providers.harnesses])

  const view = useMemo(
    () => buildCodevalancheOnboardingView({ progress, evidence }),
    [progress, evidence],
  )
  const phoneCompanionEnabled = useCodevalanchePhoneCompanionEnabled()
  const checks = useMemo(
    () => buildCodevalancheOnboardingChecks({ evidence, progress, phoneCompanionEnabled }),
    [evidence, progress, phoneCompanionEnabled],
  )
  const targets = useMemo(
    () => view.slide.checkIds.flatMap((checkId) =>
      buildCodevalancheOnboardingTargets(checkId, evidence)),
    [view.slide.checkIds, evidence],
  )

  const modelPathId = onboardingSettings.modelPathId
  // A provider the walk no longer offers (Groq speech) falls back
  // to the default rather than leaving the list showing nothing (R3 F3).
  const apiKeyProviderId = normalizeCodevalancheOnboardingApiKeyProviderId(onboardingSettings.apiKeyProviderId)
  const modelPathStatuses = useMemo(
    () => resolveCodevalancheOnboardingModelPathStatuses({
      evidence,
      storedSecretProviderIds,
      apiKeyProviderId,
      secureSecretsAvailable: isCodevalancheDesktopSecureSecretsAvailable(),
    }),
    [evidence, storedSecretProviderIds, apiKeyProviderId],
  )
  const evidenceRef = useRef(evidence)
  evidenceRef.current = evidence
  const importRows = useMemo(() => buildCodevalancheOnboardingImportRows(importEvidence), [importEvidence])
  const nothingToImportRef = useRef(false)
  nothingToImportRef.current = importEvidence.state === "read"
    && importRows.every((row) => row.state === "not_installed" || row.state === "empty")
  const firstTaskPlan = useMemo(
    () => resolveCodevalancheOnboardingFirstTaskPlan({
      selectedWorkspaceId: input.evidenceContext.selectedWorkspaceId,
      selectedPath: evidence.project.selectedPath,
      sampleProjectPath,
    }),
    [input.evidenceContext.selectedWorkspaceId, evidence.project.selectedPath, sampleProjectPath],
  )

  // The two reads with no evidence slice of their own: the keychain and the
  // grants. Both on mount, both re-read after the write that changes them.
  const readSecrets = useCallback(async () => {
    const ids = await readCodevalancheOnboardingStoredSecretProviderIds()
    if (mounted.current) setStoredSecretProviderIds(ids)
  }, [])
  const readImport = useCallback(async () => {
    setImportEvidence((current) => current.state === "read" ? current : { ...current, state: "reading" })
    const next = await readCodevalancheOnboardingImportEvidence()
    if (mounted.current) setImportEvidence(next)
  }, [])
  useEffect(() => { void readSecrets() }, [readSecrets])

  const persist = useCallback(async (next: CodevalancheOnboardingProgress): Promise<boolean> => {
    const result = await mutateCodevalancheOnboardingRecord(
      (settings) => applyCodevalancheOnboardingProgress(settings, next),
    )
    if (!mounted.current) return result.ok
    setPersistError(describeCodevalancheOnboardingRecordStatus(result.ok ? null : result.error))
    if (result.ok) {
      setOnboardingSettings(result.onboarding)
      setRecordFreshness("observed")
      setRecordObservedAt(new Date().toISOString())
    }
    return result.ok
  }, [])

  // The first opening is written the moment the walk is shown (R3 F1), so
  // closing the app on the first slide resumes the walk next launch instead of
  // leaving a record that says nobody ever saw it. Once, not per render.
  const openingPersistedRef = useRef(false)
  useEffect(() => {
    if (!opening.persist || openingPersistedRef.current) return
    openingPersistedRef.current = true
    void persist(opening.progress)
  }, [opening, persist])

  const move = useCallback((action: "continue" | "back" | "skip" | "resume_later", targetSlideId?: CodevalancheOnboardingSlideId) => {
    if (leavingRef.current) return
    // Continue on the welcome slide IS the privacy acknowledgement: the card
    // states what leaves this computer and the primary button is the "got
    // it". Skip and Back do not acknowledge anything.
    if (action === "continue" && !targetSlideId && progress.currentStepId === "welcome") void acknowledgePrivacyRef.current()
    const now = new Date().toISOString()
    let result = advanceCodevalancheOnboarding({
      progress,
      action: targetSlideId ? "jump" : action,
      targetSlideId,
      now,
    })
    // NOTHING TO IMPORT, NO IMPORT SLIDE. When the read already came back
    // with no other app's conversations on this computer, Continue from the
    // project goes straight to the first task, and the import slide is
    // recorded as skipped - which is what it is. Back still reaches it.
    if (
      !result.refused
      && !targetSlideId
      && (action === "continue" || action === "skip")
      && progress.currentStepId === "project"
      && result.progress.currentStepId === "import"
      && nothingToImportRef.current
    ) {
      result = advanceCodevalancheOnboarding({ progress: result.progress, action: "skip", now })
    }
    if (result.refused) {
      setActionMessage(studioT("studio.onboarding.moveUnavailable"))
      return
    }
    cancelFirstTask()
    setActionMessage(null)
    setProgress(result.progress)
    const persisted = persist(result.progress)
    // Leaving is the one moment where losing the write costs the user
    // something real: an unwritten `dismissed`/`completed` reopens the walk
    // uninvited next launch. Every other navigation write may land in the
    // background.
    if (action === "resume_later" || result.progress.status === "completed") {
      retryExitRef.current = () => move(action, targetSlideId)
      leavingRef.current = true
      setIsLeaving(true)
      setExitFailed(false)
      void persisted.then((saved) => {
        if (!mounted.current) return
        if (saved) input.onClose(action === "resume_later" ? "resume_later" : "finished")
        else {
          setProgress(progress)
          setExitFailed(true)
        }
      }).finally(() => {
        leavingRef.current = false
        if (mounted.current) setIsLeaving(false)
      })
    }
  }, [progress, persist, input, cancelFirstTask])

  // ------------------------------------------------------------------ verify
  const runVerification = useCallback(async () => {
    if (!modelPathId) {
      setVerification(createCodevalancheOnboardingVerification("no_choice"))
      return
    }
    const token = probeToken.current + 1
    probeToken.current = token
    setVerification(createCodevalancheOnboardingVerification("running"))
    // The API-key row is only ready when the program behind the key is here;
    // the reading carries that so the tick can never outrun it (R3 F3).
    // Read through a ref: the probe must not re-run every time a slice of the
    // evidence lands, only when the choice or its readiness changes.
    const runnerInstalled = modelPathId === "api_key"
      ? isCodevalancheOnboardingApiKeyRunnerInstalled(evidenceRef.current, apiKeyProviderId)
      : null
    let settledReading: Awaited<ReturnType<typeof probeCodevalancheOnboardingModelPath>> | null = null
    const reading = await probeCodevalancheOnboardingModelPath({
      pathId: modelPathId,
      apiKeyProviderId,
      ...(runnerInstalled === null ? {} : { apiKeyRunnerInstalled: runnerInstalled }),
      // The quota line arrives when it arrives; the tick does not wait for it.
      onUsage: (usage) => {
        if (!mounted.current || probeToken.current !== token || !settledReading) return
        setVerification(resolveCodevalancheOnboardingVerification({ ...settledReading, usage }))
      },
    })
    settledReading = reading
    if (!mounted.current || probeToken.current !== token) return
    setVerification(resolveCodevalancheOnboardingVerification(reading))
  }, [modelPathId, apiKeyProviderId])

  // THE PROBE RUNS ITSELF. On the models slide, the moment the chosen way
  // reads as ready from the inventory (signed in, key stored, model
  // installed), the live probe runs without a button and without a slide of
  // its own; a change of choice runs it again, because the verdict is keyed
  // to the choice. A way that is not ready is not probed - the row already
  // says what to do - and off the slide the verdict resets, so a stale tick
  // never survives a sign-out made elsewhere.
  const modelsSlideActive = view.slide.id === "models"
  const chosenReady = modelPathStatuses.some((entry) => entry.pathId === modelPathId && entry.state === "ready")

  // A CACHED INVENTORY RE-READS ITSELF ON ARRIVAL. The first read serves the
  // 60s cache (so opening the walk spawns no CLI probes), and on the installed
  // app that reading is what the rows showed: "Last seen signed in — check
  // again to confirm", with the live check waiting for a click. Arriving on
  // the slide is the moment the user wants the truth, so a stale providers
  // reading triggers one live re-read, once per arrival.
  // The first-task slide reads the same rows to decide whether "Start this
  // task" can be offered (R3 F4), so it re-reads a cached reading too.
  const taskSlideActive = view.slide.id === "task"
  const modelRowsShown = modelsSlideActive || taskSlideActive
  const providersStale = evidence.providers.state === "read" && evidence.providers.stale
  const refreshedOnArrivalRef = useRef(false)
  useEffect(() => {
    if (!modelRowsShown) {
      refreshedOnArrivalRef.current = false
      return
    }
    if (refreshedOnArrivalRef.current || !providersStale) return
    refreshedOnArrivalRef.current = true
    refresh()
  }, [modelRowsShown, providersStale, refresh])

  // BACK FROM THE BROWSER, CHECK AGAIN (R3 F6). A sign-in or an install the
  // walk started finishes in another window; "Finish it there, then continue"
  // read as "press Continue", which skipped the check. While one is pending,
  // the window regaining focus re-reads the inventory — once per return, never
  // on a timer — and the live check re-runs by itself when the row turns ready.
  const pendingOutsideRef = useRef(false)
  const lastReturnReadRef = useRef(0)
  useEffect(() => {
    if (!modelsSlideActive) return
    // Through the coalesced wake signal (focus and a return to visible, hidden
    // filtered out), not raw window/document listeners.
    return subscribeToCodevalancheWake(() => {
      if (!pendingOutsideRef.current) return
      // One return can still announce more than once; read once.
      const now = Date.now()
      if (now - lastReturnReadRef.current < 2_000) return
      lastReturnReadRef.current = now
      refresh()
    })
  }, [modelsSlideActive, refresh])
  useEffect(() => {
    if (chosenReady) pendingOutsideRef.current = false
  }, [chosenReady])
  useEffect(() => {
    if (!modelsSlideActive || !chosenReady) {
      setVerification(createCodevalancheOnboardingVerification(modelPathId ? "not_run" : "no_choice"))
      return
    }
    void runVerification()
  }, [modelsSlideActive, chosenReady, runVerification, modelPathId])

  // The import slide reads its sources when it is reached, and again after
  // an import, so the counts on the rows are the counts on disk. The project
  // slide reads them too, one step early, so Continue there knows whether
  // there is anything to import at all.
  const importSlideActive = view.slide.id === "import"
  const importReadActive = importSlideActive || view.slide.id === "project"
  useEffect(() => {
    if (importReadActive) void readImport()
  }, [importReadActive, readImport])

  // ------------------------------------------------------------------ models
  const selectModelPath = useCallback(async (pathId: CodevalancheOnboardingModelPathId) => {
    setOnboardingSettings((current) => ({ ...current, modelPathId: pathId }))
    const result = await mutateCodevalancheOnboardingRecord((settings) =>
      applyCodevalancheOnboardingModelPathChoice(settings, pathId, pathId === "api_key" ? apiKeyProviderId : null))
    if (!mounted.current) return
    setPersistError(describeCodevalancheOnboardingRecordStatus(result.ok ? null : result.error))
    if (result.ok) {
      setOnboardingSettings(result.onboarding)
      setRecordFreshness("observed")
      setRecordObservedAt(new Date().toISOString())
    }
  }, [apiKeyProviderId])

  // WHAT ALREADY WORKS IS ALREADY CHOSEN. Someone who signed in to Claude Code
  // or Codex before installing Codevalanche should arrive on this slide with
  // that way picked and the live check running, so Continue is the whole step.
  // Only when nothing is chosen yet, only once per walk, and only for a way
  // the inventory reads as ready: the card's "Recommended" row, never a guess.
  const recommendedPathId = useMemo(
    () => buildCodevalancheOnboardingModelPathRows({ evidence, statuses: modelPathStatuses })
      .find((row) => row.status?.state === "ready")?.id ?? null,
    [evidence, modelPathStatuses],
  )
  const autoChoseRef = useRef(false)
  useEffect(() => {
    if (!modelsSlideActive || modelPathId || !recommendedPathId || autoChoseRef.current) return
    autoChoseRef.current = true
    void selectModelPath(recommendedPathId)
  }, [modelsSlideActive, modelPathId, recommendedPathId, selectModelPath])

  const selectApiKeyProvider = useCallback(async (providerId: string) => {
    setOnboardingSettings((current) => ({ ...current, apiKeyProviderId: providerId }))
    const result = await mutateCodevalancheOnboardingRecord((settings) =>
      applyCodevalancheOnboardingModelPathChoice(settings, "api_key", providerId))
    if (!mounted.current) return
    setPersistError(describeCodevalancheOnboardingRecordStatus(result.ok ? null : result.error))
    if (result.ok) {
      setOnboardingSettings(result.onboarding)
      setRecordFreshness("observed")
      setRecordObservedAt(new Date().toISOString())
    }
  }, [])

  const saveApiKey = useCallback(async (value: string): Promise<boolean> => {
    const result = await saveCodevalancheOnboardingApiKey(apiKeyProviderId, value)
    if (!mounted.current) return result.ok
    setActionMessage(result.ok ? studioT("studio.onboarding.models.apiKey.saved") : result.message)
    if (result.ok) {
      await readSecrets()
      refresh()
    }
    return result.ok
  }, [apiKeyProviderId, readSecrets, refresh])

  const leaveForSettings = useCallback(async (openDestination: () => void) => {
    if (leavingRef.current) return
    cancelFirstTask()
    leavingRef.current = true
    setIsLeaving(true)
    setExitFailed(false)
    retryExitRef.current = () => { void leaveForSettings(openDestination) }
    try {
      const next = advanceCodevalancheOnboarding({ progress, action: "resume_later", now: new Date().toISOString() }).progress
      if (!await persist(next)) {
        if (mounted.current) setExitFailed(true)
        return
      }
      if (!mounted.current) return
      input.onClose("settings_target")
      openDestination()
    } finally {
      leavingRef.current = false
      if (mounted.current) setIsLeaving(false)
    }
  }, [progress, persist, input, cancelFirstTask])

  const runModelPathAction = useCallback(async (
    pathId: CodevalancheOnboardingModelPathId,
    action: CodevalancheOnboardingModelPathAction,
  ) => {
    setActionMessage(null)
    setSignInLink(null)
    setBusyTargetKind(`model:${action}`)
    try {
      switch (action) {
        case "sign_in": {
          if (pathId === "gemini" || pathId === "kimi") {
            // The same route Settings › Installed CLIs signs these in with.
            const { runCodevalancheDesktopNativeCliSignIn } = await loadCodevalancheOnboardingCliDoors()
            const result = await runCodevalancheDesktopNativeCliSignIn(pathId)
            if (!mounted.current) break
            if (result.ok) pendingOutsideRef.current = true
            const tool = (evidenceRef.current.providers.detectedClis ?? [])
              .find((cli) => cli.cliId === pathId)?.label ?? pathId
            setActionMessage(result.ok
              ? studioT("studio.onboarding.models.signInOpened")
              : describeCodevalancheOnboardingSignInFailure(tool, result.error))
            break
          }
          if (pathId !== "claude" && pathId !== "codex") break
          const result = await startCodevalancheOnboardingHarnessSignIn(pathId === "claude" ? "claude-code" : "codex")
          if (!mounted.current) break
          if (result.ok) {
            pendingOutsideRef.current = true
            if (result.authUrl) openCodevalancheOnboardingExternalPage(result.authUrl)
            if (pathId === "codex") setSignInLink(result.authUrl)
          }
          setActionMessage(result.ok ? studioT("studio.onboarding.models.signInOpened") : result.message)
          break
        }
        case "install": {
          // Install in place (R3 F2): the same bridge the Settings "Installed
          // CLIs" panel runs. For Claude the sign-in follows straight on, so
          // a Claude Pro user goes from "not on this computer" to the browser
          // sign-in in one press.
          const status = modelPathStatuses.find((entry) => entry.pathId === pathId)
          const cliId = status?.installCliId
          if (!cliId) break
          const tool = String(status.values.tool ?? "")
          const doors = await loadCodevalancheOnboardingCliDoors()
          // THE INSTALL SAYS WHERE IT IS (14 Nov 2026). The walk pressed
          // Install and showed "Working…" for as long as the installer took -
          // up to ten minutes with nothing moving. The CLI bridge already
          // publishes the phases Settings draws; the walk now listens to the
          // same channel for the length of this install. Phases only: the
          // installer reports no byte count, so the walk shows none.
          setInstallProgress({ cliId, phase: "validating" })
          const unsubscribe = subscribeToCodevalancheOnboardingCliProgress(cliId, (phase) => {
            if (mounted.current) setInstallProgress({ cliId, phase })
          })
          let installed: Awaited<ReturnType<typeof doors.runCodevalancheDesktopCliInstall>>
          try {
            installed = await doors.runCodevalancheDesktopCliInstall(cliId)
          } finally {
            unsubscribe()
            if (mounted.current) setInstallProgress(null)
          }
          if (!mounted.current) break
          if (!installed.ok) {
            setActionMessage(studioT("studio.onboarding.models.installFailed", {
              tool,
              reason: doors.describeCodevalancheDesktopCliFailureReason(tool, installed.error),
            }))
            break
          }
          publishCodevalancheDesktopProviderRuntimeChanged()
          refresh()
          if (cliId === "claude" && pathId === "claude") {
            const signIn = await startCodevalancheOnboardingHarnessSignIn("claude-code")
            if (!mounted.current) break
            if (signIn.ok) pendingOutsideRef.current = true
            setActionMessage(signIn.ok
              ? studioT("studio.onboarding.models.installedFinishSignIn", { tool })
              : signIn.message)
            break
          }
          setActionMessage(studioT("studio.onboarding.models.installed", { tool }))
          break
        }
        case "download": {
          // The engine starts first unless it was answering (lot C · C2).
          const result = await startCodevalancheOnboardingLocalModelInstall(codevalancheRouteFetch, {
            engineAvailable: evidenceRef.current.localAi.engineAvailable,
            modelId: evidenceRef.current.localAi.starterModelId,
          })
          setActionMessage(result.ok ? describeCodevalancheOnboardingDownloadStarted() : result.message)
          if (result.ok) refresh()
          break
        }
        case "open_settings": {
          const section = pathId === "local" ? "localAi" : "providers"
          await leaveForSettings(() => openCodevalancheOnboardingSettingsTarget(
            targets.find((target) => target.kind === "settings_section" && target.settingsSection === section)
              ?? { kind: "settings_section", label: "", description: "", settingsSection: section, settingsAnchorTestId: null, harnessId: null, primary: false },
          ))
          break
        }
        case "retry": {
          void readSecrets()
          refresh()
          break
        }
        case "save_key": {
          // The form on the row saves; the row's own button only focuses it.
          document.querySelector<HTMLInputElement>('[data-testid="codevalanche-onboarding-api-key-input"]')?.focus()
          break
        }
      }
    } finally {
      if (mounted.current) setBusyTargetKind(null)
    }
  }, [refresh, readSecrets, targets, modelPathStatuses, leaveForSettings])

  // ----------------------------------------------------------------- project
  const adoptRegistration = useCallback((registration: CodevalancheOnboardingWorkspaceRegistration) => {
    if (!registration.ok) {
      setActionMessage(registration.message)
      return
    }
    input.onProjectRegistered?.({ id: registration.workspaceId, name: registration.name, rootDir: registration.rootDir })
    setActionMessage(studioT("studio.onboarding.project.opened", { path: registration.rootDir }))
    refresh()
  }, [input, refresh])

  const chooseFolder = useCallback(async () => {
    setActionMessage(null)
    setProjectBusy("pick")
    try {
      const picked = await pickCodevalancheOnboardingProjectFolder()
      if (!picked.ok || !picked.path) {
        setActionMessage(picked.canceled
          ? studioT("studio.onboarding.project.noFolderChosen")
          : picked.error ?? studioT("studio.onboarding.project.pickerUnavailable"))
        return
      }
      adoptRegistration(await registerCodevalancheOnboardingWorkspace(picked.path))
    } finally {
      if (mounted.current) setProjectBusy(null)
    }
  }, [adoptRegistration])

  const createSampleProject = useCallback(async () => {
    setActionMessage(null)
    setProjectBusy("sample")
    try {
      const sample = await createCodevalancheOnboardingSampleProject()
      if (!sample.ok) {
        setActionMessage(sample.message)
        return
      }
      setSampleProjectPath(sample.path)
      const registration = await registerCodevalancheOnboardingWorkspace(sample.path)
      if (registration.ok) {
        input.onProjectRegistered?.({ id: registration.workspaceId, name: registration.name, rootDir: registration.rootDir })
        setActionMessage(studioT(
          sample.created ? "studio.onboarding.project.sampleCreated" : "studio.onboarding.project.sampleReused",
          { path: sample.path },
        ))
        refresh()
      } else {
        setActionMessage(registration.message)
      }
    } finally {
      if (mounted.current) setProjectBusy(null)
    }
  }, [input, refresh])

  // ------------------------------------------------------------------ import
  const runImport = useCallback(async (sourceId: string | null) => {
    setActionMessage(null)
    setImportBusySourceId(sourceId ?? "*")
    try {
      const label = sourceId ? importRows.find((row) => row.sourceId === sourceId)?.label ?? sourceId : null
      const result = await runCodevalancheOnboardingImport(sourceId, label)
      if (!mounted.current) return
      setActionMessage(result.message)
      await readImport()
    } finally {
      if (mounted.current) setImportBusySourceId(null)
    }
  }, [importRows, readImport])

  const setImportAutosync = useCallback(async (enabled: boolean) => {
    setActionMessage(null)
    setImportAutosyncBusy(true)
    try {
      const result = await setCodevalancheOnboardingImportAutosync(enabled)
      if (!mounted.current) return
      if (!result.ok) setActionMessage(result.message)
      else setImportEvidence((current) => ({ ...current, autosyncEnabled: enabled }))
    } finally {
      if (mounted.current) setImportAutosyncBusy(false)
    }
  }, [])

  // ----------------------------------------------------------------- privacy
  const privacyWritePending = useRef(false)
  const acknowledgePrivacy = useCallback(async () => {
    // Idempotent: Continue on the welcome slide calls this every time, and a
    // second press must not un-acknowledge what the first one recorded.
    if (onboardingSettings.privacyAcknowledgedAt || privacyWritePending.current) return
    privacyWritePending.current = true
    const next = new Date().toISOString()
    const result = await mutateCodevalancheOnboardingRecord(
      (settings) => applyCodevalancheOnboardingPrivacyAcknowledgement(settings, next),
    ).finally(() => { privacyWritePending.current = false })
    if (!mounted.current) return
    setPersistError(describeCodevalancheOnboardingRecordStatus(result.ok ? null : result.error))
    if (result.ok) {
      setOnboardingSettings(result.onboarding)
      setRecordFreshness("observed")
      setRecordObservedAt(new Date().toISOString())
    }
  }, [onboardingSettings.privacyAcknowledgedAt])
  acknowledgePrivacyRef.current = acknowledgePrivacy

  // -------------------------------------------------------------- first task
  // "Start this task" needs a model this computer can run (R3 F4).
  const firstTaskChoice = useCodevalancheOnboardingFirstTaskBinding({ active: taskSlideActive, pathId: modelPathId, apiKeyProviderId })
  const firstTaskModelState = firstTaskChoice.loading ? "checking" : firstTaskChoice.choices.length ? "ready" : "missing"
  const startFirstTask = useCallback(async (prompt: string) => {
    if (!firstTaskPlan.ready || !input.onRunFirstTask || firstTaskModelState !== "ready" || !firstTaskChoice.binding) return
    const isOwn = leavingRef.current ? null : beginFirstTask()
    if (!isOwn) return
    const isCurrent = () => mounted.current && !leavingRef.current && isOwn()
    setActionMessage(null)
    try {
      const handed = await input.onRunFirstTask({ workspaceId: firstTaskPlan.workspaceId, prompt, modelBinding: firstTaskChoice.binding, isCurrent })
      if (!isCurrent()) return
      if (!handed) {
        setActionMessage(studioT("studio.onboarding.task.seedFailed"))
        return
      }
      // The task is in the composer; the walk is over. Continue on the last
      // slide IS the finish, and it writes `completed` before closing.
      move("continue")
    } finally {
      if (mounted.current && isOwn()) cancelFirstTask()
    }
  }, [firstTaskPlan, firstTaskModelState, firstTaskChoice.binding, input, move, beginFirstTask, cancelFirstTask])

  const runTarget = useCallback(async (target: CodevalancheOnboardingTarget) => {
    setActionMessage(null)
    setSignInLink(null)
    setBusyTargetKind(target.kind)
    try {
      switch (target.kind) {
        case "settings_section":
        case "open_diagnostics": {
          await leaveForSettings(() => {
            if (target.kind === "open_diagnostics") input.onOpenDiagnostics()
            else openCodevalancheOnboardingSettingsTarget(target)
          })
          break
        }
        case "harness_sign_in": {
          if (!target.harnessId) break
          const result = await startCodevalancheOnboardingHarnessSignIn(target.harnessId)
          if (!mounted.current) break
          if (result.ok) {
            pendingOutsideRef.current = true
            if (result.authUrl) openCodevalancheOnboardingExternalPage(result.authUrl)
            // Linux: the link stays visible to copy when no browser opened it.
            if (target.harnessId === "codex") setSignInLink(result.authUrl)
          }
          setActionMessage(result.ok ? studioT("studio.onboarding.models.signInOpened") : result.message)
          break
        }
        case "local_model_install": {
          const result = await startCodevalancheOnboardingLocalModelInstall(codevalancheRouteFetch, {
            engineAvailable: evidenceRef.current.localAi.engineAvailable,
            modelId: evidenceRef.current.localAi.starterModelId,
          })
          setActionMessage(result.ok ? describeCodevalancheOnboardingDownloadStarted() : result.message)
          if (result.ok) refresh()
          break
        }
        case "pick_project_folder": {
          await chooseFolder()
          break
        }
        case "retry_check": {
          refresh()
          break
        }
      }
    } finally {
      if (mounted.current) setBusyTargetKind(null)
    }
  }, [input, refresh, chooseFolder, leaveForSettings])

  return (
    <Dialog
      open={input.open}
      onOpenChange={(open) => { if (!open) move("resume_later") }}
    >
      <DialogContent closeLabel={studioT("studio.core.close")}
        data-testid="codevalanche-onboarding-overlay"
        aria-describedby={undefined}
        showCloseButton={false}
        /* `flex` overrides DialogContent's own `grid`: a grid container here is
           content-sized, so the stage's `h-full` resolved to auto and the
           footer was clipped below the dialog. A flex column with a definite
           max-height gives the slide something to shrink against. No panel, no
           border, no shadow: the card IS the dialog. */
        className="flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] flex-col gap-0 overflow-visible border-0 bg-transparent p-0 shadow-none sm:max-w-lg xl:max-w-6xl"
      >
        <DialogTitle className="sr-only">{studioT("studio.onboarding.dialogTitle")}</DialogTitle>
        <TooltipProvider><SimpleTooltip label={studioT("studio.core.close")}>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={isLeaving}
          data-testid="codevalanche-onboarding-close"
          aria-label={studioT("studio.core.close")}
          onClick={() => move("resume_later")}
          className="absolute end-0 top-0 z-20 text-white hover:bg-white/10 hover:text-white"
        >
          <X aria-hidden className="size-[var(--cv-icon)]" />
        </Button>
        </SimpleTooltip></TooltipProvider>
        {/* The banners are out of flow: in flow they grew the dialog and moved
            the primary button under a resting pointer. */}
        <div className="pointer-events-none absolute inset-x-0 top-0 z-30 flex flex-col items-center gap-1">
          {persistError ? (
            <Banner
              tone="danger"
              data-testid="codevalanche-onboarding-persist-error"
              className="cv-surface-enter pointer-events-auto max-w-[min(100%,42rem)]"
            >
              <p>{persistError}</p>
              {exitFailed ? <div className="mt-3 flex flex-wrap gap-2">
                <Button size="sm" disabled={isLeaving} onClick={() => retryExitRef.current()}>{studioT("studio.core.retry")}</Button>
                <Button size="sm" variant="outline" disabled={isLeaving} onClick={() => input.onClose("resume_later")}>
                  {studioT("studio.onboarding.closeWithoutSaving")}
                </Button>
              </div> : null}
            </Banner>
          ) : null}
          {isLeaving ? <Banner tone="info">{studioT("studio.sidebar.saving")}</Banner> : null}
          {actionMessage ? (
            <Banner
              tone="info"
              data-testid="codevalanche-onboarding-action-message"
              className="cv-surface-enter max-w-[min(100%,42rem)]"
            >
              {actionMessage}
              <CodevalancheSignInLinkFallback url={signInLink} className="mt-2" />
            </Banner>
          ) : null}
        </div>
        <CodevalancheOnboardingCanvas
          view={view}
          busy={isLeaving}
          canAdvanceOnEnter
          onBack={() => move("back")}
          onContinue={() => move("continue")}
          renderCard={(slideId) => (
            <CodevalancheOnboardingSlideCard
              slideId={slideId}
              view={view}
              allChecks={checks}
              evidence={evidence}
              targets={targets}
              busyTargetKind={busyTargetKind ?? (isRefreshing ? "retry_check" : null)}
              modelPathId={modelPathId}
              modelPathStatuses={modelPathStatuses}
              apiKeyProviderId={apiKeyProviderId}
              onSelectModelPath={(pathId) => void selectModelPath(pathId)}
              onSelectApiKeyProvider={(providerId) => void selectApiKeyProvider(providerId)}
              onSaveApiKey={saveApiKey}
              onModelPathAction={(pathId, action) => void runModelPathAction(pathId, action)}
              verification={verification}
              onVerify={() => void runVerification()}
              sampleProjectPath={sampleProjectPath}
              projectBusy={projectBusy}
              onChooseFolder={() => void chooseFolder()}
              onCreateSampleProject={() => void createSampleProject()}
              importEvidence={importEvidence}
              importRows={importRows}
              importBusySourceId={importBusySourceId}
              importAutosyncBusy={importAutosyncBusy}
              onRunImport={(sourceId) => void runImport(sourceId)}
              onSetImportAutosync={(enabled) => void setImportAutosync(enabled)}
              firstTaskPlan={firstTaskPlan}
              firstTaskModelState={firstTaskModelState}
              firstTaskChoices={firstTaskChoice.choices}
              firstTaskChoiceKey={firstTaskChoice.selected}
              firstTaskChoicesError={firstTaskChoice.error}
              onSelectFirstTaskChoice={(key) => { cancelFirstTask(); firstTaskChoice.select(key) }}
              onRetryFirstTaskChoices={() => { cancelFirstTask(); firstTaskChoice.retry() }}
              firstTaskBusy={firstTaskBusy}
              onStartFirstTask={(prompt) => void startFirstTask(prompt)}
              installProgress={installProgress}
              busy={isLeaving}
              onResumeLater={() => move("resume_later")}
              onJump={(targetSlideId) => move("continue", targetSlideId)}
              onTarget={(target) => void runTarget(target)}
              onBack={() => move("back")}
              onContinue={() => move("continue")}
              onSkip={() => move("skip")}
            />
          )}
        />
      </DialogContent>
    </Dialog>
  )
}

/**
 * The Settings "Installed CLIs" doors — install and sign-in for Claude Code,
 * Gemini CLI and Kimi — loaded when a row's button is pressed. The module
 * belongs to Settings, which the Studio loads lazily; importing it statically
 * here would put it on every Studio boot for the few seconds of a first run.
 */
function loadCodevalancheOnboardingCliDoors() {
  return import("@/app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel")
}

/**
 * Opens a sign-in page the way the rest of the desktop app opens an outside
 * page: through the host's own browser door, falling back to a new window.
 */
function openCodevalancheOnboardingExternalPage(url: string): void {
  if (typeof window === "undefined") return
  void openCodevalancheDesktopExternalWithBrowserFallback(
    resolveCodevalancheDesktopExternalHost(window),
    url,
    (target, name, features) => window.open(target, name, features),
  )
}

/**
 * Signed-in first, then installed, then the rest. Ranking rather than picking:
 * an unranked list still resolves, it just borrows the other harness's word for
 * the level.
 */
export function rankCodevalancheOnboardingHarnesses(
  harnesses: readonly { readonly harnessId: string; readonly installed: boolean; readonly signedIn: boolean }[],
): readonly string[] {
  return [...harnesses]
    .sort((left, right) => rank(right) - rank(left))
    .map((harness) => harness.harnessId)
}

function rank(harness: { readonly installed: boolean; readonly signedIn: boolean }): number {
  if (harness.signedIn) return 2
  if (harness.installed) return 1
  return 0
}

/**
 * Always ends with both harnesses, so the read-back has a vocabulary even
 * before the inventory has answered. Duplicates are dropped.
 */
export function resolveCodevalancheOnboardingHarnessPreference(
  ranked: readonly string[],
): readonly string[] {
  return [...new Set([...ranked, "claude-code", "codex"])]
}
