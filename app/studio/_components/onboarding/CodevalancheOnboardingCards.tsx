"use client"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Card } from "@/components/ui/card"
import { BlankSlate } from "@/components/ui/blank-slate"
import { ChipGroup } from "@/components/ui/chip-group"
import { IconTile, type IconTileTone } from "@/components/ui/icon-tile"
import { Kbd } from "@/components/ui/kbd"
import { StepProgress } from "@/components/ui/step-progress"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { Check, ChevronRight, FolderOpen, HardDrive, Send, ShieldCheck, Sparkles } from "@/components/ui/icons"
import { lazy, Suspense, useState } from "react"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

import { cn } from "@/lib/utils"
import type { CodevalancheOnboardingInstallProgress } from "@/lib/desktop/onboarding/codevalancheOnboardingInstallProgress"
import type { CodevalancheOnboardingCheck } from "@/lib/desktop/onboarding/codevalancheOnboardingChecks"
import type { CodevalancheOnboardingEvidence } from "@/lib/desktop/onboarding/codevalancheOnboardingEvidence"
import type {
  CodevalancheOnboardingFirstTaskModelState,
  CodevalancheOnboardingFirstTaskPlan,
} from "@/lib/desktop/onboarding/codevalancheOnboardingFirstTask"
import type {
  CodevalancheOnboardingImportEvidence,
  CodevalancheOnboardingImportRow,
} from "@/lib/desktop/onboarding/codevalancheOnboardingImport"
import {
  CODEVALANCHE_ONBOARDING_PRIMARY_LABEL_KEYS,
  type CodevalancheOnboardingView,
} from "@/lib/desktop/onboarding/codevalancheOnboardingMachine"
import {
  CODEVALANCHE_ONBOARDING_API_KEY_PROVIDERS,
  type CodevalancheOnboardingModelPathAction,
  type CodevalancheOnboardingModelPathId,
  type CodevalancheOnboardingModelPathStatus,
  type CodevalancheOnboardingVerification,
} from "@/lib/desktop/onboarding/codevalancheOnboardingModelPath"
import {
  formatCodevalancheOnboardingEvidenceLine,
  type CodevalancheOnboardingEvidenceLine,
} from "@/lib/desktop/onboarding/codevalancheOnboardingEvidenceLine"
import type { CodevalancheOnboardingSlideId } from "@/lib/desktop/onboarding/codevalancheOnboardingSteps"
import type { CodevalancheOnboardingTarget } from "@/lib/desktop/onboarding/codevalancheOnboardingTargets"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import { ProviderIcon } from "@/app/studio/_components/ProviderIcon"

import { CodevalancheOnboardingCard } from "./CodevalancheOnboardingCard"
import { CodevalancheOnboardingFigure } from "./CodevalancheOnboardingFigures"
import { CodevalancheOnboardingModelsCard } from "./CodevalancheOnboardingModelsCard"
import type { CodevalancheOnboardingFirstTaskChoice } from "./useCodevalancheOnboardingFirstTaskBinding.ts"

/**
 * The six cards. Each is a pure function of props: the live checks, the
 * evidence, the model-path statuses, the probe's verdict, the grant rows, the
 * first-task plan. None of them fetches and none of them decides what a state
 * means — every sentence on a card is a translation of a value the model
 * produced, and every tick is a state the model reached from a live read.
 *
 * WHAT A CARD MAY SAY IS DONE. Exactly one thing per card, in the same place
 * on every card (`CardState`): the live check it carries — and on the models
 * card, beneath it, the probe's own verdict (`LiveCheck`), which is the only
 * tick that means "this tool answered just now". A card whose headline is a constant is a card that lies on
 * some machine, so the headline is the slide's title and the CONCLUSION is the
 * check's.
 */

export type CodevalancheOnboardingCardProps = {
  readonly view: CodevalancheOnboardingView
  /** Every check, not just the focused slide's. One source for one conclusion. */
  readonly allChecks: readonly CodevalancheOnboardingCheck[]
  readonly evidence: CodevalancheOnboardingEvidence
  readonly targets: readonly CodevalancheOnboardingTarget[]
  readonly busyTargetKind: string | null
  // models
  readonly modelPathId: CodevalancheOnboardingModelPathId | null
  readonly modelPathStatuses: readonly CodevalancheOnboardingModelPathStatus[]
  readonly apiKeyProviderId: string
  readonly onSelectModelPath: (pathId: CodevalancheOnboardingModelPathId) => void
  readonly onSelectApiKeyProvider: (providerId: string) => void
  readonly onSaveApiKey: (value: string) => Promise<boolean>
  readonly onModelPathAction: (pathId: CodevalancheOnboardingModelPathId, action: CodevalancheOnboardingModelPathAction) => void
  // live check (on the models card)
  readonly verification: CodevalancheOnboardingVerification
  readonly onVerify: () => void
  // project
  readonly sampleProjectPath: string | null
  readonly projectBusy: "pick" | "sample" | null
  readonly onChooseFolder: () => void
  readonly onCreateSampleProject: () => void
  // import
  readonly importEvidence: CodevalancheOnboardingImportEvidence
  readonly importRows: readonly CodevalancheOnboardingImportRow[]
  /** The source being imported, `"*"` for all, or null. */
  readonly importBusySourceId: string | null
  readonly importAutosyncBusy: boolean
  readonly onRunImport: (sourceId: string | null) => void
  readonly onSetImportAutosync: (enabled: boolean) => void
  // task
  readonly firstTaskPlan: CodevalancheOnboardingFirstTaskPlan
  /**
   * Whether anything here can run the first task (R3 F4). Absent reads as
   * `ready`, which is what the card did before the gate existed.
   */
  readonly firstTaskModelState?: CodevalancheOnboardingFirstTaskModelState
  readonly firstTaskChoices?: readonly CodevalancheOnboardingFirstTaskChoice[]
  readonly firstTaskChoiceKey?: string
  readonly firstTaskChoicesError?: boolean
  readonly onSelectFirstTaskChoice?: (key: string) => void
  readonly onRetryFirstTaskChoices?: () => void
  readonly firstTaskBusy: boolean
  readonly onStartFirstTask: (prompt: string) => void
  /**
   * The install the walk started, as the CLI bridge reports it. Phases only:
   * the installer publishes no byte count, so none is shown.
   */
  readonly installProgress?: CodevalancheOnboardingInstallProgress | null
  // shared
  /** A leave or a finish is being written; the footer waits for it. */
  readonly busy?: boolean
  readonly onResumeLater?: () => void
  readonly onTarget: (target: CodevalancheOnboardingTarget) => void
  readonly onBack: () => void
  readonly onContinue: () => void
  readonly onSkip: () => void
  /** Straight to a slide: "Choose a folder" → Project, "Connect an AI" → Models. */
  readonly onJump?: (slideId: CodevalancheOnboardingSlideId) => void
}


export function CodevalancheOnboardingSlideCard(
  input: CodevalancheOnboardingCardProps & { readonly slideId: CodevalancheOnboardingSlideId },
) {
  switch (input.slideId) {
    case "welcome": return <WelcomeCard {...input} />
    case "appearance": return <AppearanceCard {...input} />
    case "models": return <ModelsCard {...input} />
    case "project": return <ProjectCard {...input} />
    case "import": return <ImportCard {...input} />
    case "task": return <TaskCard {...input} />
  }
}

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-onboarding-accent)]"

/**
 * One line across the card: leave, where you are, back, continue.
 *
 * The named steps and "Set up later" used to sit under the card, on the scrim.
 * Final design (owner, 14 Nov 2026): they are the card's own footer, so the
 * guide is one object and the way out is beside the way forward.
 */
function CardFooter(input: {
  readonly view: CodevalancheOnboardingView
  readonly busy?: boolean
  readonly onBack: () => void
  readonly onSkip: () => void
  readonly onContinue: () => void
  readonly onJump?: (slideId: CodevalancheOnboardingSlideId) => void
  readonly onResumeLater?: () => void
}) {
  const currentLabel = studioT(input.view.primaryLabelKey)
  const rail = input.view.rail
  const QUIET = "h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)] px-2 text-platform-caption font-medium text-[var(--codevalanche-onboarding-text-muted)] transition-colors hover:text-[var(--cv-fg)] disabled:opacity-50"
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      {input.onResumeLater ? (
        <Button variant="native" size="unstyled"
          type="button"
          data-testid="codevalanche-onboarding-resume-later"
          disabled={input.busy}
          onClick={input.onResumeLater}
          className={cn(QUIET, FOCUS)}
        >
          {studioT("studio.remaining.setUpLater")}
        </Button>
      ) : null}

      {/* How far along, and a way straight to any step. A step passed is not a
          tick: Continue on an untouched step passes it too, and only the live
          checks inside the card may say something is set up. */}
      <StepProgress
        data-testid="codevalanche-onboarding-pager"
        className="mx-auto"
        ariaLabel={studioT("studio.remaining.setupSteps")}
        disabled={input.busy}
        onSelect={(id) => input.onJump?.(id as CodevalancheOnboardingSlideId)}
        steps={rail.map((entry) => ({
          id: entry.slideId,
          testId: `codevalanche-onboarding-rail-${entry.slideId}`,
          state: entry.isCurrent ? "current" : entry.isCompleted || entry.isSkipped ? "done" : "upcoming",
          label: studioT("studio.onboarding.stepLabel", {
            position: entry.position,
            count: rail.length,
            title: studioT(entry.railKey),
            status: entry.isCurrent
              ? studioT("studio.remaining.currentStep")
              : entry.isCompleted
                ? studioT("studio.onboarding.stepCompletedSuffix")
                : entry.isSkipped
                  ? studioT("studio.onboarding.stepSkippedSuffix")
                  : "",
          }),
        }))}
      />

      <div className="ms-auto flex items-center gap-2">
        {input.view.canSkip ? (
          <Button variant="native" size="unstyled"
            type="button"
            data-testid="codevalanche-onboarding-skip"
            onClick={input.onSkip}
            className={cn(QUIET, FOCUS)}
          >
            {studioT(input.view.skipLabelKey)}
          </Button>
        ) : null}

        {input.view.canGoBack ? (
          <Button variant="native" size="unstyled"
            type="button"
            data-testid="codevalanche-onboarding-back"
            onClick={input.onBack}
            className={cn(QUIET, FOCUS)}
          >
            {studioT("studio.remaining.back")}
          </Button>
        ) : null}

        {/* THE PRIMARY BUTTON IS ONE SIZE FOR THE WHOLE WALK. Every label the
            walk can produce is stacked in one grid cell and all but the current
            one hidden, so a right-aligned button does not move its left edge -
            and the pointer resting on it - when the label changes. Measured
            before this design: 25px of drift between "Continue" and the last
            slide's label at 1920x1080. The keycap beside it is the Enter key,
            which does the same thing. */}
        <Button variant="native" size="unstyled"
          type="button"
          data-testid="codevalanche-onboarding-continue"
          onClick={input.onContinue}
          className={cn("codevalanche-onboarding-primary grid h-[var(--cv-control-lg)] shrink-0 grid-flow-col items-center gap-2 rounded-[var(--cv-radius-control)] px-4 text-platform-caption font-semibold", FOCUS)}
        >
          {[...new Set([...CODEVALANCHE_ONBOARDING_PRIMARY_LABEL_KEYS.map((key) => studioT(key)), currentLabel])].map((label) => {
            const isCurrent = label === currentLabel
            return (
              <span
                key={label}
                aria-hidden={isCurrent ? undefined : true}
                className={cn("col-start-1 row-start-1 whitespace-nowrap", isCurrent || "invisible")}
              >
                {label}
              </span>
            )
          })}
          <Kbd aria-hidden="true" className="col-start-2 row-start-1 hidden border-current/30 bg-transparent text-current opacity-70 sm:inline-flex">{"↵"}</Kbd>
        </Button>
      </div>
    </div>
  )
}

/**
 * The card's live state, in one line, in the same place on every card. The
 * ONLY thing on a card allowed to say a step is done, and it says it from the
 * check rather than from anything the card computed.
 */
function CardState(input: {
  readonly check: CodevalancheOnboardingCheck | undefined
  readonly retry?: CodevalancheOnboardingTarget
  readonly busyTargetKind: string | null
  readonly onTarget: (target: CodevalancheOnboardingTarget) => void
}) {
  if (!input.check) return null
  if (input.check.state === "satisfied") {
    return (
      <p
        data-testid="codevalanche-onboarding-state-satisfied"
        data-onboarding-state="satisfied"
        className="flex items-center gap-2 text-platform-caption font-medium text-[var(--cv-success)]"
      >
        <Check aria-hidden className="size-[var(--cv-icon)]" />
        {input.check.evidenceLine ? studioT("studio.onboarding.observedJustNow") : input.check.headline}
        {input.check.evidenceLine ? (
          <span className="truncate font-mono font-normal text-[var(--codevalanche-onboarding-text-muted)]" title={input.check.evidenceLine}>
            {input.check.evidenceLine}
          </span>
        ) : null}
      </p>
    )
  }
  return (
    <div
      data-testid={`codevalanche-onboarding-state-${input.check.state}`}
      data-onboarding-state={input.check.state}
      className="flex items-start justify-between gap-3"
    >
      <p className="min-w-0 text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]">
        {input.check.detail}
      </p>
      {input.retry ? (
        <Button variant="native" size="unstyled"
          type="button"
          data-testid="codevalanche-onboarding-target-retry_check"
          onClick={() => input.onTarget(input.retry!)}
          className={cn("cv-text-target shrink-0 rounded-[var(--cv-radius-control)] px-1 text-platform-caption font-medium text-[var(--codevalanche-onboarding-accent-text)] underline-offset-4 hover:underline", FOCUS)}
        >
          {input.busyTargetKind === "retry_check" ? studioT("studio.remaining.checking") : studioT("studio.remaining.checkAgain")}
        </Button>
      ) : null}
    </div>
  )
}

function SmallButton(input: {
  readonly testId: string
  readonly busy?: boolean
  readonly disabled?: boolean
  readonly primary?: boolean
  readonly onClick: () => void
  readonly children: React.ReactNode
  readonly title?: string
}) {
  return (
    <Button variant="native" size="unstyled"
      type="button"
      data-testid={input.testId}
      title={input.title}
      disabled={input.busy || input.disabled}
      onClick={input.onClick}
      className={cn(
        "inline-flex h-[var(--cv-control-md)] shrink-0 items-center rounded-[var(--cv-radius-control)] px-3 text-platform-caption font-medium transition-colors disabled:opacity-50",
        input.primary
          ? "codevalanche-onboarding-primary"
          : "border border-[var(--cv-border-subtle)] text-[var(--cv-fg)] ui-hover-card ui-hover-surface",
        FOCUS,
      )}
    >
      {input.busy ? studioT("studio.onboarding.working") : input.children}
    </Button>
  )
}

function Lead(input: { readonly text: string }) {
  return (
    <p className="text-platform-caption text-[var(--cv-fg-secondary)]">{input.text}</p>
  )
}

/**
 * The measured line under a headline.
 *
 * IT TAKES SEGMENTS, NOT A SENTENCE. What the walk quotes here is part
 * machine state and part Codevalanche's own connecting words, and the second
 * part has to translate: a Romanian user reading a Romanian headline must not
 * find `Claude Code 2.1.0: signed in` under it. The resolver hands over a list
 * whose `quote` segments are text it did not author and whose `phrase`
 * segments are keys, and this is where the keys become words. The monospace
 * face is kept, because the line is still predominantly a quotation.
 *
 * A plain string is still accepted for the rows that carry one (the grants
 * list quotes a settings field and its value, with nothing authored between).
 */
function EvidenceLine(input: { readonly text: string | CodevalancheOnboardingEvidenceLine | null }) {
  const text = typeof input.text === "string" || input.text === null || input.text === undefined
    ? input.text
    : formatCodevalancheOnboardingEvidenceLine(input.text, studioT)
  if (!text) return null
  return (
    <span
      className="block truncate font-mono text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]"
      title={text}
    >
      {text}
    </span>
  )
}

// ---------------------------------------------------------------------------
// 1 · Welcome
// ---------------------------------------------------------------------------

function WelcomeCard(input: CodevalancheOnboardingCardProps) {
  const privacyCheck = input.allChecks.find((check) => check.stepId === "privacy")
  return (
    <CodevalancheOnboardingCard
      testId="codevalanche-onboarding-step-welcome"
      eyebrow={studioT("studio.onboarding.welcome.eyebrow")}
      title={studioT("studio.onboarding.welcome.title")}
      figure={<CodevalancheOnboardingFigure slideId="welcome" />}
      footer={<CardFooter view={input.view} busy={input.busy} onBack={input.onBack} onSkip={input.onSkip} onContinue={input.onContinue} onJump={input.onJump} onResumeLater={input.onResumeLater} />}
      lead={<>
        <Lead text={studioT("studio.onboarding.welcome.lead")} />
        {/* Three facts about what stays here, before the first decision: the
            question a first-time user has about an app that runs their AI
            accounts is "what happens to my code", and this is the answer. */}
        <ul data-testid="codevalanche-onboarding-welcome-plan" className="flex flex-col gap-3 pt-1">
          {WELCOME_FACTS.map((entry) => (
            <li key={entry.titleKey} className="flex items-center gap-3">
              <IconTile tone={entry.tone}><entry.Icon /></IconTile>
              <span className="min-w-0 flex-1">
                <span className="block text-platform-caption font-semibold text-[var(--cv-fg)]">{studioT(entry.titleKey)}</span>
                <span className="block text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]">{studioT(entry.bodyKey)}</span>
              </span>
            </li>
          ))}
        </ul>
        {/* The privacy statement in full, and nothing to tick: pressing
            Continue on this card IS the acknowledgement (the overlay records
            it). The three facts above are its summary; this is the sentence
            that is acknowledged. */}
        <p
          data-testid="codevalanche-onboarding-privacy-line"
          className="text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]"
        >
          {studioT("studio.onboarding.welcome.privacy")}
        </p>
        {/* Only the recorded acknowledgement is worth a line here. Before it, the
            check's detail sends the reader to "the privacy step", which is this
            card: the sentence pointed at the paragraph right above it. */}
        {privacyCheck?.state === "satisfied" ? (
          <CardState
            check={privacyCheck}
            busyTargetKind={input.busyTargetKind}
            onTarget={input.onTarget}
          />
        ) : null}
      </>}
    />
  )
}

const WELCOME_FACTS = [
  { titleKey: "studio.onboarding.welcome.fact.code.title", bodyKey: "studio.onboarding.welcome.fact.code.body", Icon: HardDrive, tone: "accent" },
  { titleKey: "studio.onboarding.welcome.fact.accounts.title", bodyKey: "studio.onboarding.welcome.fact.accounts.body", Icon: ShieldCheck, tone: "success" },
  { titleKey: "studio.onboarding.welcome.fact.send.title", bodyKey: "studio.onboarding.welcome.fact.send.body", Icon: Send, tone: "merge" },
] as const satisfies readonly { readonly titleKey: CodevalancheStudioLocaleKey; readonly bodyKey: CodevalancheStudioLocaleKey; readonly Icon: unknown; readonly tone: IconTileTone }[]

// ---------------------------------------------------------------------------
// 1b · Appearance ("Make it yours")
// ---------------------------------------------------------------------------

// The controls come from Settings › Appearance; loaded when this step arrives.
const CodevalancheOnboardingAppearanceControls = lazy(() =>
  import("./CodevalancheOnboardingAppearanceControls").then((module) => ({ default: module.CodevalancheOnboardingAppearanceControls })))

function AppearanceCard(input: CodevalancheOnboardingCardProps) {
  return (
    <CodevalancheOnboardingCard
      testId="codevalanche-onboarding-step-appearance"
      eyebrow={studioT(input.view.slide.railKey)}
      title={studioT("studio.onboarding.appearance.title")}
      lead={<Lead text={studioT("studio.onboarding.appearance.lead")} />}
      footer={<CardFooter view={input.view} busy={input.busy} onBack={input.onBack} onSkip={input.onSkip} onContinue={input.onContinue} onJump={input.onJump} onResumeLater={input.onResumeLater} />}
    >
      <Suspense fallback={null}>
        <CodevalancheOnboardingAppearanceControls />
      </Suspense>
    </CodevalancheOnboardingCard>
  )
}

// ---------------------------------------------------------------------------
// 2 · Models
// ---------------------------------------------------------------------------

function ModelsCard(input: CodevalancheOnboardingCardProps) {
  return (
    <CodevalancheOnboardingModelsCard
      view={input.view}
      allChecks={input.allChecks}
      evidence={input.evidence}
      targets={input.targets}
      busyTargetKind={input.busyTargetKind}
      modelPathId={input.modelPathId}
      modelPathStatuses={input.modelPathStatuses}
      onSelectModelPath={input.onSelectModelPath}
      onModelPathAction={input.onModelPathAction}
      verification={input.verification}
      onVerify={input.onVerify}
      installProgress={input.installProgress}
      footer={(
        <CardFooter
          view={input.view}
          busy={input.busy}
          onBack={input.onBack}
          onSkip={input.onSkip}
          onContinue={input.onContinue}
          onJump={input.onJump}
          onResumeLater={input.onResumeLater}
        />
      )}
      apiKeyForm={(
        <ApiKeyForm
          providerId={input.apiKeyProviderId}
          onSelectProvider={input.onSelectApiKeyProvider}
          onSave={input.onSaveApiKey}
        />
      )}
      renderLead={(text) => <Lead text={text} />}
      renderSmallButton={(props) => <SmallButton {...props} />}
      renderEvidenceLine={(text) => <EvidenceLine text={text} />}
      renderCardState={({ check, retry }) => (
        <CardState
          check={check}
          retry={retry}
          busyTargetKind={input.busyTargetKind}
          onTarget={input.onTarget}
        />
      )}
    />
  )
}

/**
 * The key goes straight to the encrypted bridge. The field is cleared the
 * moment the save answers, whatever the answer was, so a key never sits in a
 * React state longer than the round-trip that stores it.
 */
function ApiKeyForm(input: {
  readonly providerId: string
  readonly onSelectProvider: (providerId: string) => void
  readonly onSave: (value: string) => Promise<boolean>
}) {
  const [value, setValue] = useState("")
  const [saving, setSaving] = useState(false)
  const submit = async () => {
    if (!value.trim() || saving) return
    setSaving(true)
    try {
      await input.onSave(value)
    } finally {
      setValue("")
      setSaving(false)
    }
  }
  return (
    <span
      className="flex flex-wrap items-center gap-2"
      data-testid="codevalanche-onboarding-api-key-form"
      onClick={(event) => event.stopPropagation()}
    >
      {/* Every provider with its own mark (owner, 14 Nov 2026), instead of a
          closed list of names. */}
      <ChipGroup
        value={input.providerId}
        onValueChange={input.onSelectProvider}
        ariaLabel={studioT("studio.onboarding.models.apiKey.providerLabel")}
        className="w-full"
        options={CODEVALANCHE_ONBOARDING_API_KEY_PROVIDERS.map((provider) => ({
          value: provider.providerId,
          testId: `codevalanche-onboarding-api-key-provider-${provider.providerId}`,
          label: <span className="inline-flex items-center gap-2">
            <ProviderIcon provider={provider.providerId as never} className="size-[var(--cv-icon)] shrink-0" />
            {provider.label}
          </span>,
        }))}
      />
      <Input
        type="password"
        autoComplete="off"
        spellCheck={false}
        aria-label={studioT("studio.onboarding.models.apiKey.inputLabel")}
        placeholder={studioT("studio.onboarding.models.apiKey.placeholder")}
        data-testid="codevalanche-onboarding-api-key-input"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void submit() } }}
        className="h-8 min-w-0 flex-1 px-2 font-mono text-platform-caption"
      />
      <SmallButton
        testId="codevalanche-onboarding-api-key-save"
        busy={saving}
        disabled={!value.trim()}
        primary
        onClick={() => void submit()}
      >
        {studioT("studio.onboarding.models.action.saveKey")}
      </SmallButton>
    </span>
  )
}

// ---------------------------------------------------------------------------
// 3 · Project
// ---------------------------------------------------------------------------

function ProjectCard(input: CodevalancheOnboardingCardProps) {
  const check = input.allChecks.find((entry) => entry.stepId === "project")
  const retryTarget = input.targets.find((target) => target.kind === "retry_check")
  const opened = check?.state === "satisfied" && input.evidence.project.selectedPath
    ? input.evidence.project.selectedPath
    : null
  return (
    <CodevalancheOnboardingCard
      testId="codevalanche-onboarding-step-project"
      eyebrow={studioT(input.view.slide.railKey)}
      title={studioT("studio.onboarding.project.title")}
      lead={<Lead text={studioT("studio.onboarding.project.lead")} />}
      footer={<CardFooter view={input.view} busy={input.busy} onBack={input.onBack} onSkip={input.onSkip} onContinue={input.onContinue} onJump={input.onJump} onResumeLater={input.onResumeLater} />}
    >
      {/* ONE THING TO DO, SAID ONCE (owner, 14 Nov 2026): "it is not clear I
          have to pick a folder". The folder is the slide - a large target with
          the button in it - and the sample project is a quiet second row. */}
      <Card
        padding="none"
        className="border-dashed border-[color-mix(in_srgb,var(--codevalanche-onboarding-accent)_55%,var(--cv-border-subtle))]"
      >
        <BlankSlate
          size="sm"
          icon={<FolderOpen />}
          title={opened
            ? <span
              data-testid="codevalanche-onboarding-state-satisfied"
              data-onboarding-state="satisfied"
              className="flex max-w-full items-center justify-center gap-2 text-[var(--cv-success)]"
            >
              <Check aria-hidden className="size-[var(--cv-icon)] shrink-0" />
              <span className="min-w-0 truncate font-mono" title={opened}>{studioT("studio.onboarding.project.opened", { path: opened })}</span>
            </span>
            : studioT("studio.onboarding.project.chooseFolderHint")}
          action={
            <Button
              type="button"
              variant={opened ? "outline" : "default"}
              data-testid="codevalanche-onboarding-project-choose"
              aria-label={input.projectBusy === "pick" ? studioT("studio.onboarding.working") : studioT("studio.onboarding.project.chooseFolder")}
              aria-busy={input.projectBusy === "pick" || undefined}
              disabled={input.projectBusy !== null}
              onClick={input.onChooseFolder}
            >
              <FolderOpen aria-hidden />
              {input.projectBusy === "pick" ? studioT("studio.onboarding.working") : studioT("studio.onboarding.project.chooseFolder")}
            </Button>
          }
          className="px-4 py-4"
        />
      </Card>
      <ProjectChoice
        testId="codevalanche-onboarding-project-sample"
        Icon={Sparkles}
        title={studioT("studio.onboarding.project.createSample")}
        hint={studioT("studio.onboarding.project.createSampleHint")}
        busy={input.projectBusy === "sample"}
        locked={input.projectBusy !== null}
        onClick={input.onCreateSampleProject}
      />
      {opened ? null : (
        <CardState check={check} retry={retryTarget} busyTargetKind={input.busyTargetKind} onTarget={input.onTarget} />
      )}
    </CodevalancheOnboardingCard>
  )
}

/** A whole row that is one button: icon, what it does, why, and a chevron. */
function ProjectChoice(input: {
  readonly testId: string
  readonly Icon: typeof FolderOpen
  readonly title: string
  readonly hint: string
  readonly busy: boolean
  /** Another choice is running; this row waits for it rather than racing it. */
  readonly locked: boolean
  readonly onClick: () => void
}) {
  return (
    <Button variant="native" size="unstyled"
      type="button"
      data-testid={input.testId}
      aria-busy={input.busy || undefined}
      disabled={input.locked}
      onClick={input.onClick}
      className={cn(
        "group flex w-full items-center gap-3 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-3 py-2 text-start transition-colors disabled:opacity-60 duration-[var(--motion-base)] ease-[var(--ease-out)] ui-hover-card ui-hover-surface",
        FOCUS,
      )}
    >
      <IconTile tone="merge"><input.Icon /></IconTile>
      <span className="min-w-0 flex-1">
        <span className="block text-platform-caption font-semibold text-[var(--cv-fg)]">
          {input.busy ? studioT("studio.onboarding.working") : input.title}
        </span>
        <span className="block text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]">
          {input.hint}
        </span>
      </span>
      <ChevronRight aria-hidden className="size-[var(--cv-icon)] shrink-0 text-[var(--codevalanche-onboarding-text-muted)] transition-transform duration-[var(--motion-base)] group-hover:translate-x-0.5" />
    </Button>
  )
}

// ---------------------------------------------------------------------------
// 4 · Import
// ---------------------------------------------------------------------------

/**
 * The conversations other apps left on this computer, one row per app, each
 * with the count the import route counted; "Import" on a row, "Import all"
 * when more than one has something, and the background-sync switch the
 * Settings › Import section owns. Optional in every direction: Skip is
 * always there and nothing later depends on it.
 */
function ImportCard(input: CodevalancheOnboardingCardProps) {
  const evidence = input.importEvidence
  const importable = input.importRows.filter((row) => row.canImport)
  const busyAll = input.importBusySourceId === "*"
  // Nothing installed, or installed with nothing in it. A source that could
  // not be read keeps its row: its reason is worth reading.
  const nothingToImport = input.importRows.every((row) => row.state === "not_installed" || row.state === "empty")
  return (
    <CodevalancheOnboardingCard
      testId="codevalanche-onboarding-step-import"
      eyebrow={studioT(input.view.slide.railKey)}
      title={studioT("studio.onboarding.import.title")}
      lead={<Lead text={studioT("studio.onboarding.import.lead")} />}
      footer={<CardFooter view={input.view} busy={input.busy} onBack={input.onBack} onSkip={input.onSkip} onContinue={input.onContinue} onJump={input.onJump} onResumeLater={input.onResumeLater} />}
    >
      {evidence.state === "failed" ? (
        <p
          data-testid="codevalanche-onboarding-import-failed"
          data-onboarding-state="error"
          className="text-platform-caption text-[var(--cv-fg-secondary)]"
        >
          {studioT("studio.onboarding.import.readFailed", { reason: evidence.error ?? studioT("studio.onboarding.reasonNotReported") })}
        </p>
      ) : evidence.state !== "read" ? (
        <p data-testid="codevalanche-onboarding-import-checking" className="text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]">
          {studioT("studio.onboarding.import.checking")}
        </p>
      ) : nothingToImport ? (
        // Three rows that each say "Not found on this computer" told the user
        // nothing the one sentence below does not, and the sync switch under
        // them had nothing to keep in sync.
        <Card variant="inset" padding="sm" data-testid="codevalanche-onboarding-import-none">
          <BlankSlate size="sm" title={studioT("studio.onboarding.import.none")} className="py-0" />
        </Card>
      ) : (
        <ul className="flex flex-col gap-2">
          {input.importRows.map((row) => {
            const busy = input.importBusySourceId === row.sourceId || busyAll
            return (
              <li
                key={row.sourceId}
                data-testid={`codevalanche-onboarding-import-${row.sourceId}`}
                data-import-state={row.state}
                className="flex items-center gap-3 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-3 py-2"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-platform-caption font-semibold text-[var(--cv-fg)]">{row.label}</span>
                  <span className={cn(
                    "block text-platform-caption",
                    row.canImport ? "text-[var(--cv-fg-secondary)]" : "text-[var(--codevalanche-onboarding-text-muted)]",
                  )}>
                    {studioT(row.lineKey, row.values)}
                  </span>
                </span>
                {row.canImport ? (
                  <SmallButton
                    testId={`codevalanche-onboarding-import-run-${row.sourceId}`}
                    primary={importable.length === 1}
                    busy={busy}
                    disabled={input.importBusySourceId !== null}
                    onClick={() => input.onRunImport(row.sourceId)}
                  >
                    {studioT("studio.onboarding.import.action.import")}
                  </SmallButton>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
      {evidence.state === "read" && !nothingToImport ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox
              data-testid="codevalanche-onboarding-import-autosync"
              checked={evidence.autosyncEnabled === true}
              disabled={evidence.autosyncEnabled === null || input.importAutosyncBusy}
              onChange={(event) => input.onSetImportAutosync(event.target.checked)}
            />
            <span className="text-platform-caption text-[var(--cv-fg-secondary)]">
              {studioT("studio.onboarding.import.keepInSync")}
              <span className="block text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]">
                {studioT("studio.onboarding.import.keepInSyncBody")}
              </span>
            </span>
          </label>
          {importable.length > 1 ? (
            <SmallButton
              testId="codevalanche-onboarding-import-run-all"
              primary
              busy={busyAll}
              disabled={input.importBusySourceId !== null}
              onClick={() => input.onRunImport(null)}
            >
              {studioT("studio.onboarding.import.action.importAll")}
            </SmallButton>
          ) : null}
        </div>
      ) : null}
      <p className="text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]">
        {studioT("studio.onboarding.import.chatgptHint")}
      </p>
    </CodevalancheOnboardingCard>
  )
}

// ---------------------------------------------------------------------------
// 5 · First task
// ---------------------------------------------------------------------------

/**
 * "You're all set": what the walk left ready, one line per check that is
 * satisfied right now. Only satisfied ones: a list of what is missing is the
 * checklist's job, and the ending is not a second checklist.
 */
const DONE_SUMMARY_CHECK_IDS = ["providers", "local_ai", "project", "privacy"] as const

function DoneSummary(input: { readonly checks: readonly CodevalancheOnboardingCheck[] }) {
  const done = DONE_SUMMARY_CHECK_IDS
    .map((stepId) => input.checks.find((check) => check.stepId === stepId))
    .filter((check): check is CodevalancheOnboardingCheck => check?.state === "satisfied")
  if (!done.length) return null
  return (
    <ul data-testid="codevalanche-onboarding-done-summary" className="flex flex-col gap-2 pt-1">
      {done.map((check) => (
        <li key={check.stepId} data-done-check={check.stepId} className="flex items-start gap-2 text-platform-caption text-[var(--cv-fg)]">
          <Check aria-hidden className="mt-0.5 size-[var(--cv-icon)] shrink-0 text-[var(--cv-success)]" />
          <span className="min-w-0">{check.headline}</span>
        </li>
      ))}
    </ul>
  )
}

function TaskCard(input: CodevalancheOnboardingCardProps) {
  const plan = input.firstTaskPlan
  const check = input.allChecks.find((entry) => entry.stepId === "first_task")
  const prompt = plan.ready ? studioT(plan.promptKey) : null
  const modelState = input.firstTaskModelState ?? "ready"
  const canStart = plan.ready && !!prompt && modelState === "ready" && !input.firstTaskChoicesError
    && (input.firstTaskChoices === undefined || !!input.firstTaskChoiceKey)
  // "Choose a folder" goes to the Project slide, and "Connect an AI" to the
  // Models slide. Both used to be `onBack`, which from here is the Import
  // slide (R3 F10).
  const jump = (slideId: CodevalancheOnboardingSlideId) => (input.onJump ? input.onJump(slideId) : input.onBack())
  return (
    <CodevalancheOnboardingCard
      testId="codevalanche-onboarding-step-task"
      eyebrow={studioT(input.view.slide.railKey)}
      title={studioT(canStart ? "studio.onboarding.task.doneTitle" : "studio.onboarding.task.title")}
      lead={<>
        {canStart ? <Lead text={studioT("studio.onboarding.task.doneLead")} /> : null}
        <DoneSummary checks={input.allChecks} />
      </>}
      footer={<CardFooter view={input.view} busy={input.busy} onBack={input.onBack} onSkip={input.onSkip} onContinue={input.onContinue} onJump={input.onJump} onResumeLater={input.onResumeLater} />}
    >
      {plan.ready && prompt ? (
        <>
          <p className="text-platform-caption font-semibold uppercase tracking-[0.04em] text-[var(--codevalanche-onboarding-text-muted)]">
            {studioT("studio.onboarding.task.promptLabel")}
          </p>
          <blockquote
            data-testid="codevalanche-onboarding-task-prompt"
            data-project-kind={plan.projectKind}
            className="rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] border-s-[length:var(--cv-space-1)] border-s-[var(--codevalanche-onboarding-accent)] bg-[var(--cv-surface)] px-4 py-2 text-platform-caption text-[var(--cv-fg)]"
          >
            {prompt}
          </blockquote>
          {/* With nothing connected the picker has nothing to offer: an empty
              "Choose a model" beside "Connect an AI first" was two answers to
              one question, and only the second one leads anywhere. */}
          {input.firstTaskChoices && modelState !== "missing" ? (
            <div className="flex items-center gap-3">
              <Select value={input.firstTaskChoiceKey ?? ""} onValueChange={input.onSelectFirstTaskChoice}>
                <SelectTrigger className="min-w-0" aria-label={studioT("studio.composer.submit.chooseModel")} data-testid="codevalanche-onboarding-task-model">
                  <SelectValue placeholder={studioT("studio.composer.submit.chooseModel")} />
                </SelectTrigger>
                <SelectContent>
                  {input.firstTaskChoices.map((choice) => <SelectItem key={choice.key} value={choice.key}>{choice.label}</SelectItem>)}
                </SelectContent>
              </Select>
              <SmallButton testId="codevalanche-onboarding-task-model-retry" disabled={modelState === "checking"} onClick={() => input.onRetryFirstTaskChoices?.()}>
                {studioT("studio.onboarding.verify.checkAgain")}
              </SmallButton>
            </div>
          ) : null}
          {input.firstTaskChoicesError ? <p role="status" className="text-platform-caption text-[var(--cv-fg-secondary)]">{studioT("studio.composer.modelPicker.loadFailedBody")}</p> : modelState === "missing" ? (
            // Nothing here can run it yet (R3 F4): say so, and go to the one
            // slide that fixes it, instead of handing the task to a composer
            // whose Send is dead.
            <div
              data-testid="codevalanche-onboarding-task-needs-model"
              className="flex items-center justify-between gap-3 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-4 py-2"
            >
              <span className="text-platform-caption text-[var(--cv-fg-secondary)]">
                {studioT("studio.onboarding.task.needsModel")}
              </span>
              <SmallButton testId="codevalanche-onboarding-task-connect" primary onClick={() => jump("models")}>
                {studioT("studio.onboarding.connectAi")}
              </SmallButton>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-3">
              <span className="text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]">
                {studioT(modelState === "checking" ? "studio.onboarding.models.status.checking" : "studio.onboarding.task.startHint")}
              </span>
              <SmallButton
                testId="codevalanche-onboarding-task-start"
                primary
                busy={input.firstTaskBusy}
                disabled={modelState !== "ready" || (input.firstTaskChoices !== undefined && !input.firstTaskChoiceKey)}
                onClick={() => input.onStartFirstTask(prompt)}
              >
                {studioT("studio.onboarding.task.start")}
              </SmallButton>
            </div>
          )}
        </>
      ) : (
        <div
          data-testid="codevalanche-onboarding-task-blocked"
          className="flex items-center justify-between gap-3 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-4 py-2"
        >
          <span className="text-platform-caption text-[var(--cv-fg-secondary)]">
            {studioT(plan.ready ? "studio.onboarding.task.needsProject" : plan.reasonKey)}
          </span>
          <SmallButton testId="codevalanche-onboarding-task-back" onClick={() => jump("project")}>
            {studioT("studio.onboarding.project.chooseFolder")}
          </SmallButton>
        </div>
      )}
      {input.evidence.firstTask.reviewDecisionCount > 0 ? (
        <p className="text-platform-caption text-[var(--cv-success)]">
          {studioT("studio.onboarding.task.reviewed", { count: input.evidence.firstTask.reviewDecisionCount })}
        </p>
      ) : null}
      {canStart || check?.state !== "attention" ? <CardState check={check} busyTargetKind={input.busyTargetKind} onTarget={input.onTarget} /> : null}
    </CodevalancheOnboardingCard>
  )
}
