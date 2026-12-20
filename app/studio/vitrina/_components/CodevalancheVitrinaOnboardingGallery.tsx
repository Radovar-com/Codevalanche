"use client"

import { useRef, useState } from "react"
import { CodevalancheWelcomeView } from "@/app/_components/CodevalancheWelcomeView"
import { CodevalancheOnboardingSlideCard } from "@/app/studio/_components/onboarding/CodevalancheOnboardingCards"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { buildCodevalancheOnboardingChecks } from "@/lib/desktop/onboarding/codevalancheOnboardingChecks"
import { createEmptyCodevalancheOnboardingEvidence } from "@/lib/desktop/onboarding/codevalancheOnboardingEvidence"
import { resolveCodevalancheOnboardingFirstTaskModelState, resolveCodevalancheOnboardingFirstTaskPlan } from "@/lib/desktop/onboarding/codevalancheOnboardingFirstTask"
import { buildCodevalancheOnboardingImportRows, createEmptyCodevalancheOnboardingImportEvidence } from "@/lib/desktop/onboarding/codevalancheOnboardingImport"
import { buildCodevalancheOnboardingView } from "@/lib/desktop/onboarding/codevalancheOnboardingMachine"
import {
  CODEVALANCHE_ONBOARDING_DEFAULT_API_KEY_PROVIDER_ID,
  createCodevalancheOnboardingVerification,
  resolveCodevalancheOnboardingModelPathStatuses,
  type CodevalancheOnboardingModelPathId,
} from "@/lib/desktop/onboarding/codevalancheOnboardingModelPath"
import { createCodevalancheOnboardingProgress, recordCodevalancheOnboardingStepVisited } from "@/lib/desktop/onboarding/codevalancheOnboardingProgress"
import { CODEVALANCHE_ONBOARDING_SLIDES, type CodevalancheOnboardingSlideId } from "@/lib/desktop/onboarding/codevalancheOnboardingSteps"
import { buildCodevalancheOnboardingTargets } from "@/lib/desktop/onboarding/codevalancheOnboardingTargets"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { vitrinaLifecycleCopy } from "@/lib/localization/codevalancheVitrinaLifecycleCopy"

const SCENARIO_TIME = "2026-11-01T12:00:00.000Z"
const noAction = () => {}

function WelcomePreview() {
  const { t } = useCodevalancheStudioLocalization()
  const [open, setOpen] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const primaryAction = useRef<HTMLButtonElement>(null)

  function close() {
    setOpen(false)
    setWaiting(false)
    trigger.current?.focus()
  }

  return <div onClickCapture={event => {
    if (open && event.target instanceof Element && event.target.closest("a[href]")) event.preventDefault()
  }}>
    <Button ref={trigger} variant="outline" data-testid="vitrina-welcome-open" onClick={() => setOpen(true)}>
      {t("studio.account.welcomeTitle")}
    </Button>
    {open && <CodevalancheWelcomeView
      studioT={t}
      showGoogle
      showApple
      showGithub
      canSkip
      canSignup
      primaryActionRef={primaryAction}
      isWaiting={waiting}
      busy={waiting}
      startAccountAuth={() => setWaiting(true)}
      skipForNow={close}
      cancel={() => setWaiting(false)}
      handleDialogKeyDown={event => { if (event.key === "Escape") close() }}
    />}
  </div>
}

export function CodevalancheVitrinaOnboardingGallery() {
  const { t, translator } = useCodevalancheStudioLocalization()
  const copy = vitrinaLifecycleCopy(translator.locale)
  const [modelPathId, setModelPathId] = useState<CodevalancheOnboardingModelPathId | null>(null)
  const [apiKeyProviderId, setApiKeyProviderId] = useState<string>(CODEVALANCHE_ONBOARDING_DEFAULT_API_KEY_PROVIDER_ID)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [verificationRequested, setVerificationRequested] = useState(false)
  const baseline = createEmptyCodevalancheOnboardingEvidence()
  const evidence = { ...baseline, project: { ...baseline.project, selectedPath } }
  const importEvidence = createEmptyCodevalancheOnboardingImportEvidence()
  const modelPathStatuses = resolveCodevalancheOnboardingModelPathStatuses({
    evidence,
    apiKeyProviderId,
    storedSecretProviderIds: [],
    secureSecretsAvailable: true,
  })
  const verification = createCodevalancheOnboardingVerification(
    verificationRequested ? "running" : modelPathId ? "not_run" : "no_choice",
  )

  function jump(slideId: CodevalancheOnboardingSlideId) {
    const title = document.getElementById(`onboarding-title-${slideId}`)
    title?.focus({ preventScroll: true })
    title?.parentElement?.scrollIntoView({ block: "start" })
  }

  return <section id="onboarding" aria-labelledby="vitrina-onboarding-title" className="grid min-w-0 gap-4">
    <h2 id="vitrina-onboarding-title" className="text-platform-title font-semibold">{t("studio.onboarding.dialogTitle")}</h2>
    <p className="text-platform-body text-[var(--cv-fg-muted)]">{copy.sample}</p>
    <Card className="p-4"><WelcomePreview /></Card>
    {CODEVALANCHE_ONBOARDING_SLIDES.map((slide, index) => {
      const progress = recordCodevalancheOnboardingStepVisited(createCodevalancheOnboardingProgress(), slide.id, SCENARIO_TIME)
      const view = buildCodevalancheOnboardingView({ evidence, progress })
      const next = CODEVALANCHE_ONBOARDING_SLIDES[index + 1]
      const previous = CODEVALANCHE_ONBOARDING_SLIDES[index - 1]
      return <Card key={slide.id} id={`onboarding-${slide.id}`} data-vitrina-example data-vitrina-onboarding-card
        className="min-w-0 scroll-mt-[var(--vitrina-anchor-inset,var(--cv-control-lg))]">
        <h3 id={`onboarding-title-${slide.id}`} tabIndex={-1} data-vitrina-example-title className="px-4 pt-3 text-platform-label font-semibold">
          {t(slide.railKey)}
        </h3>
        <div className="min-w-0 p-3 lg:h-[28rem]">
          <CodevalancheOnboardingSlideCard
            slideId={slide.id}
            view={view}
            allChecks={buildCodevalancheOnboardingChecks({ evidence, progress })}
            evidence={evidence}
            targets={view.slide.checkIds.flatMap(check => buildCodevalancheOnboardingTargets(check, evidence))}
            busyTargetKind={null}
            modelPathId={modelPathId}
            modelPathStatuses={modelPathStatuses}
            apiKeyProviderId={apiKeyProviderId}
            onSelectModelPath={path => { setModelPathId(path); setVerificationRequested(false) }}
            onSelectApiKeyProvider={setApiKeyProviderId}
            onSaveApiKey={async () => false}
            onModelPathAction={noAction}
            verification={verification}
            onVerify={() => setVerificationRequested(true)}
            sampleProjectPath={selectedPath}
            projectBusy={null}
            onChooseFolder={() => setSelectedPath("C:/Projects/Example")}
            onCreateSampleProject={() => setSelectedPath("C:/Projects/codevalanche-sample")}
            importEvidence={importEvidence}
            importRows={buildCodevalancheOnboardingImportRows(importEvidence)}
            importBusySourceId={null}
            importAutosyncBusy={false}
            onRunImport={noAction}
            onSetImportAutosync={noAction}
            firstTaskPlan={resolveCodevalancheOnboardingFirstTaskPlan({
              selectedWorkspaceId: selectedPath ? "vitrina-workspace" : null,
              selectedPath,
              sampleProjectPath: selectedPath,
            })}
            firstTaskModelState={resolveCodevalancheOnboardingFirstTaskModelState({ statuses: modelPathStatuses, verified: false })}
            firstTaskBusy={false}
            onStartFirstTask={noAction}
            onTarget={noAction}
            onJump={jump}
            onBack={() => { if (previous) jump(previous.id) }}
            onContinue={() => { if (next) jump(next.id) }}
            onSkip={() => { if (next) jump(next.id) }}
          />
        </div>
      </Card>
    })}
  </section>
}
