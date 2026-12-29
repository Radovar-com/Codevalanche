"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { ArrowRight, RefreshCw, RotateCcw } from "@/components/ui/icons"
import { useCodevalancheDesktopSettingsSectionActive } from "./codevalancheDesktopSettingsSectionActivity"

import { Button } from "@/components/ui/button"
import { CodevalancheOnboardingCheckRow } from "@/app/studio/_components/onboarding/CodevalancheOnboardingCheckRow"
import { requestCodevalancheOnboardingWalk } from "@/app/studio/_components/onboarding/CodevalancheOnboardingGate"
import { mutateCodevalancheOnboardingRecord } from "@/app/studio/_components/onboarding/codevalancheOnboardingStore"
import { useCodevalancheOnboardingEvidence } from "@/app/studio/_components/onboarding/useCodevalancheOnboardingEvidence"
import { useCodevalancheOnboardingStudioContext } from "@/app/studio/_components/onboarding/useCodevalancheOnboardingStudioContext"
import {
  buildCodevalancheOnboardingSetupGuide,
  describeCodevalancheOnboardingCompletion,
} from "@/lib/desktop/onboarding/codevalancheOnboardingChecklist"
import { buildCodevalancheOnboardingChecks } from "@/lib/desktop/onboarding/codevalancheOnboardingChecks"
import {
  applyCodevalancheOnboardingProgress,
  createDefaultCodevalancheOnboardingSettings,
  type CodevalancheOnboardingSettings,
} from "@/lib/desktop/onboarding/codevalancheOnboardingSettings"
import { resetCodevalancheOnboardingProgress } from "@/lib/desktop/onboarding/codevalancheOnboardingProgress"
import { loadCodevalancheOnboardingRecord } from "@/app/studio/_components/onboarding/codevalancheOnboardingStore"
import type { CodevalancheOnboardingRecordFreshness } from "@/app/studio/_components/onboarding/codevalancheOnboardingStore"
import { describeCodevalancheOnboardingRecordStatus } from "@/lib/desktop/onboarding/codevalancheOnboardingRecordStatus"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SETTINGS_GROUP_TITLE_TRAILING_CLASS,
  SETTINGS_PAGE_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
} from "@/lib/ui/settings-layout-styles"
import { getCodevalancheOnboardingSlide, type CodevalancheOnboardingSlideId, type CodevalancheOnboardingStepId } from "@/lib/desktop/onboarding/codevalancheOnboardingSteps"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useCodevalanchePhoneCompanionEnabled } from "@/app/studio/_components/useCodevalanchePhoneCompanionFeature"

const CHECK_SLIDES: Partial<Record<CodevalancheOnboardingStepId, CodevalancheOnboardingSlideId>> = {
  privacy: "welcome", providers: "models", local_ai: "models", project: "project", first_task: "task",
}

const GROUPS = [
  { id: "todo", titleKey: "settings.setup.group.todo" },
  { id: "done", titleKey: "settings.setup.group.done" },
] as const

/**
 * The permanent door. Everything the walk showed, available forever, without
 * the walk.
 *
 * WHY IT IS A SETTINGS SECTION RATHER THAN A "REPLAY ONBOARDING" BUTTON. The
 * question people actually bring back after week one is not "show me the tour
 * again", it is "is my Claude Code still signed in". A replay button does not
 * answer it; a live list of the same checks does, and Rerun is one control
 * inside it rather than the whole feature. (#99, owner 11 Oct 2026: there is
 * no permission level here any more; the composer's picker shows the
 * harness's own setting.)
 *
 * IT NEVER HIDES A ROW. The sidebar's "Finish setup" entry
 * (CodevalancheStudioSidebarSetupNotice) disappears once an AI is connected,
 * because it is a nag. This is a reference: someone
 * looking for the local-models row needs it there whether or not it is green,
 * so `buildCodevalancheOnboardingSetupGuide` returns every step and this renders all
 * of them.
 *
 * RESET IS DISTINCT FROM RERUN, AND SAYS SO. Rerun reopens the walk where it
 * stopped. Reset throws the record away first, so the walk starts genuinely
 * fresh with no ticks carried over from the previous pass. Both are always
 * offered; neither is ever the only one.
 */
export function CodevalancheDesktopSetupGuideSection() {
  const sectionActive = useCodevalancheDesktopSettingsSectionActive()
  const [onboarding, setOnboarding] = useState<CodevalancheOnboardingSettings>(
    createDefaultCodevalancheOnboardingSettings,
  )
  const [recordError, setRecordError] = useState<string | null>(null)
  const [recordFreshness, setRecordFreshness] = useState<CodevalancheOnboardingRecordFreshness | "reading">("reading")
  const [recordObservedAt, setRecordObservedAt] = useState<string | null>(null)
  const [recordReloadToken, setRecordReloadToken] = useState(0)
  const [isReadingRecord, setIsReadingRecord] = useState(true)
  const [isResetting, setIsResetting] = useState(false)
  const resumable = onboarding.progress.status === "dismissed" || onboarding.progress.status === "in_progress"

  useEffect(() => {
    let active = true
    setIsReadingRecord(true)
    void loadCodevalancheOnboardingRecord().then((result) => {
      if (!active) return
      setIsReadingRecord(false)
      setOnboarding(result.onboarding)
      setRecordFreshness(result.freshness)
      setRecordObservedAt(result.observedAt)
      // Absence is silent. A settings file nobody has written yet is what a
      // first run looks like, and this is the screen that must not alarm.
      setRecordError(describeCodevalancheOnboardingRecordStatus(result.ok ? null : result.error, studioT, "read"))
    })
    return () => { active = false }
  }, [recordReloadToken])

  const studio = useCodevalancheOnboardingStudioContext()
  const { evidence: read, refresh, isRefreshing } = useCodevalancheOnboardingEvidence({
    enabled: sectionActive,
    onboardingSettings: onboarding,
    onboardingRecordState: recordFreshness,
    onboardingRecordObservedAt: recordObservedAt,
    // Both harnesses, in catalog order: this surface may render before the
    // inventory has answered.
    harnessIds: ["claude-code", "codex"],
    workspaces: studio.workspaces,
    selectedWorkspaceId: studio.selectedWorkspaceId,
    changedFileCount: 0,
  })

  // The evidence only sees a list; one that was not read says nothing about the projects.
  const evidence = useMemo(() => studio.loaded ? read : {
    ...read, project: { ...read.project, state: studio.failed ? "failed" as const : "reading" as const },
  }, [read, studio.loaded, studio.failed])

  // The phone row exists only while the phone companion preview flag is on.
  const phoneCompanionEnabled = useCodevalanchePhoneCompanionEnabled()
  const guide = useMemo(
    () => buildCodevalancheOnboardingSetupGuide({ evidence, progress: onboarding.progress, phoneCompanionEnabled }),
    [evidence, onboarding.progress, phoneCompanionEnabled],
  )
  const checks = useMemo(
    () => buildCodevalancheOnboardingChecks({ evidence, progress: onboarding.progress, phoneCompanionEnabled }),
    [evidence, onboarding.progress, phoneCompanionEnabled],
  )

  const reset = useCallback(async () => {
    setIsResetting(true)
    const result = await mutateCodevalancheOnboardingRecord((settings) =>
      applyCodevalancheOnboardingProgress(
        settings,
        resetCodevalancheOnboardingProgress(onboarding.progress, new Date().toISOString()),
      ))
    setIsResetting(false)
    setRecordError(describeCodevalancheOnboardingRecordStatus(result.ok ? null : result.error))
    if (result.ok) {
      setOnboarding(result.onboarding)
      setRecordFreshness("observed")
      setRecordObservedAt(new Date().toISOString())
      requestCodevalancheOnboardingWalk({ returnToSettings: true })
    }
  }, [onboarding.progress])

  return (
    <section
      data-testid="codevalanche-desktop-setup-guide"
      className={SETTINGS_PAGE_CLASS}
    >
      {/* One line of state and two actions (owner, 2026-09-06: "extremely
          simple"). The explanatory paragraph is gone - every row below is
          checked live and says so itself - and the reset is a text link under
          the rows rather than a third button competing with the two that
          matter. Owner, 12 Oct 2026: the page title stands outside any card, as on
          every Settings page, and the state rides on the title line. */}
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 id="codevalanche-setup-guide-title" className={SETTINGS_PAGE_TITLE_CLASS}>
            {settingsT("settings.common.setupGuide")}</h2>
          <span data-testid="codevalanche-setup-guide-summary" className={SETTINGS_GROUP_TITLE_TRAILING_CLASS}>
            {describeCodevalancheOnboardingCompletion(guide.summary)}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            data-testid="codevalanche-setup-guide-recheck"
            variant="outline"
            size="sm"
            disabled={isRefreshing || isReadingRecord}
            onClick={() => { setRecordReloadToken((token) => token + 1); studio.readAgain(); refresh() }}
          >
            <RefreshCw aria-hidden className="size-[var(--cv-icon)]" />
            {isRefreshing || isReadingRecord ? settingsT("common.checking") : settingsT("settings.setup.checkAgain")}
          </Button>
          <Button
            type="button"
            data-testid="codevalanche-setup-guide-rerun"
            variant="secondary"
            size="sm"
            disabled={isReadingRecord}
            onClick={() => requestCodevalancheOnboardingWalk({ returnToSettings: true })}
            title={settingsT("settings.setup.reopensTheGuidedSetupWhereYouStoppedNothing")}
          >
            {resumable ? settingsT("settings.common.resume") : settingsT("settings.setup.rerunSetup")}</Button>
        </div>
      </header>

      {recordError ? (
        <p
          role="alert"
          data-testid="codevalanche-setup-guide-record-error"
          className="rounded-[var(--cv-radius-panel)] bg-[color-mix(in_srgb,var(--cv-warning)_12%,var(--cv-surface))] px-3 py-2 text-platform-caption text-[var(--cv-warning)]"
        >
          {recordError}
        </p>
      ) : null}

      {/* Owner, 14 Nov 2026: this page follows the Settings layout like every
          other one - a title, then titled groups, a group being a card of
          rows. What is still to do comes first and is the only place a row
          offers its step; what is done is listed under it, one line each.
          A group with nothing in it is not drawn. */}
      {GROUPS.map((group) => {
        const rows = checks.filter((check) => (check.state === "satisfied") === (group.id === "done"))
        if (rows.length === 0) return null
        return (
          <section key={group.id} data-testid={`codevalanche-setup-guide-group-${group.id}`} className={SETTINGS_GROUP_CLASS}>
            <h3 className={SETTINGS_GROUP_TITLE_CLASS}>
              {settingsT(group.titleKey)}
              <span className={`ml-2 font-normal ${SETTINGS_GROUP_TITLE_TRAILING_CLASS}`}>{rows.length}</span>
            </h3>
            <div className={`${SETTINGS_CARD_CLASS} divide-y divide-[var(--cv-border-subtle)]`}>
              {rows.map((check) => {
                const slideId = CHECK_SLIDES[check.stepId]
                return (
                  <CodevalancheOnboardingCheckRow
                    key={check.stepId}
                    check={check}
                    variant="row"
                    compact={group.id === "done"}
                    action={slideId ? (
                      <Button
                        type="button"
                        variant={group.id === "done" ? "ghost" : "outline"}
                        size="sm"
                        data-testid={`codevalanche-setup-guide-open-${check.stepId}`}
                        onClick={() => requestCodevalancheOnboardingWalk({ returnToSettings: true, slideId })}
                      >
                        {studioT(getCodevalancheOnboardingSlide(slideId).railKey)}
                        <ArrowRight aria-hidden className="size-[var(--cv-icon)]" />
                      </Button>
                    ) : null}
                  />
                )
              })}
            </div>
          </section>
        )
      })}
      <Button variant="native" size="unstyled"
        type="button"
        data-testid="codevalanche-setup-guide-reset"
        disabled={isResetting || isReadingRecord}
        onClick={() => void reset()}
        title={settingsT("settings.setup.clearsTheRecordOfWhichStepsYouWalked")}
        className="cv-text-target flex w-fit items-center gap-2 text-platform-caption text-[var(--cv-fg-muted)] underline-offset-2 ui-hover-surface rounded-[var(--cv-radius-control)] disabled:opacity-50"
      >
        <RotateCcw aria-hidden className="size-[var(--cv-icon)]" />
        {isResetting ? settingsT("settings.setup.resetting") : settingsT("settings.setup.resetAndStartOver")}
      </Button>
    </section>
  )
}
