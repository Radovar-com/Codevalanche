"use client"

import type { ReactNode } from "react"
import { Cpu, KeyRound } from "@/components/ui/icons"

import { Card } from "@/components/ui/card"
import { IconTile } from "@/components/ui/icon-tile"
import { Input } from "@/components/ui/input"
import { ProgressBar } from "@/components/ui/progress"
import { StatusPill, type StatusTone } from "@/components/ui/status"
import { ProviderIcon } from "@/app/studio/_components/ProviderIcon"
import type { CodevalancheOnboardingCheck } from "@/lib/desktop/onboarding/codevalancheOnboardingChecks"
import type { CodevalancheOnboardingEvidence } from "@/lib/desktop/onboarding/codevalancheOnboardingEvidence"
import type { CodevalancheOnboardingEvidenceLine } from "@/lib/desktop/onboarding/codevalancheOnboardingEvidenceLine"
import type { CodevalancheOnboardingInstallProgress } from "@/lib/desktop/onboarding/codevalancheOnboardingInstallProgress"
import type { CodevalancheOnboardingView } from "@/lib/desktop/onboarding/codevalancheOnboardingMachine"
import {
  buildCodevalancheOnboardingModelPathRows,
  type CodevalancheOnboardingModelPathAction,
  type CodevalancheOnboardingModelPathId,
  type CodevalancheOnboardingModelPathStatus,
  type CodevalancheOnboardingVerification,
} from "@/lib/desktop/onboarding/codevalancheOnboardingModelPath"
import type { CodevalancheOnboardingTarget } from "@/lib/desktop/onboarding/codevalancheOnboardingTargets"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { cn } from "@/lib/utils"

import { CodevalancheOnboardingCard } from "./CodevalancheOnboardingCard"

const MODEL_PATH_ACTION_KEYS: Record<CodevalancheOnboardingModelPathAction, CodevalancheStudioLocaleKey> = {
  sign_in: "studio.onboarding.models.action.signIn",
  open_settings: "studio.onboarding.models.action.openSettings",
  download: "studio.onboarding.models.action.download",
  save_key: "studio.onboarding.models.action.saveKey",
  retry: "studio.onboarding.models.action.retry",
  install: "studio.onboarding.models.action.install",
}

/**
 * The ChatGPT row's sign-in IS a ChatGPT sign-in — Codex signs in with the
 * person's ChatGPT account — so its button says so, in the same words the
 * composer's model picker uses (R3 F6, lot C · C2). Every other row keeps the
 * shared words.
 */
function resolveModelPathActionLabelKey(
  pathId: CodevalancheOnboardingModelPathId,
  action: CodevalancheOnboardingModelPathAction,
): CodevalancheStudioLocaleKey {
  return pathId === "codex" && action === "sign_in"
    ? "studio.onboarding.models.action.signInWithChatGpt"
    : MODEL_PATH_ACTION_KEYS[action]
}

/** The mark in front of a way: the provider's own logo, or a tile for the two ways that have none. */
function ModelPathMark(input: { readonly option: { readonly id: CodevalancheOnboardingModelPathId; readonly iconProviderId: unknown }; readonly size?: "sm" | "md" }) {
  const box = input.size === "sm" ? "size-[var(--cv-icon-lg)] rounded-[var(--cv-radius-control)]" : "size-[var(--cv-control-md)] rounded-[var(--cv-radius-control)]"
  if (input.option.iconProviderId) {
    return (
      <span aria-hidden className={cn("grid shrink-0 place-items-center border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)]", box)}>
        <ProviderIcon provider={input.option.iconProviderId as never} className={input.size === "sm" ? "size-[var(--cv-icon)]" : "size-[var(--cv-icon-lg)]"} />
      </span>
    )
  }
  return (
    <IconTile tone={input.option.id === "api_key" ? "warning" : "merge"} size={input.size === "sm" ? "sm" : "md"} className={input.size === "sm" ? "size-[var(--cv-icon-lg)] rounded-[var(--cv-radius-control)] [&>svg]:size-[var(--cv-icon)]" : undefined}>
      {input.option.id === "api_key" ? <KeyRound /> : <Cpu />}
    </IconTile>
  )
}

const INSTALL_PHASE_KEYS = {
  validating: "studio.onboarding.models.install.validating",
  updating: "studio.onboarding.models.install.updating",
  rechecking: "studio.onboarding.models.install.rechecking",
} as const satisfies Record<CodevalancheOnboardingInstallProgress["phase"], CodevalancheStudioLocaleKey>

type SmallButtonInput = {
  readonly testId: string
  readonly busy?: boolean
  readonly disabled?: boolean
  readonly primary?: boolean
  readonly onClick: () => void
  readonly children: ReactNode
  readonly title?: string
}

/**
 * The probe's verdict, as the chosen row's own status. The overlay runs the
 * probe the moment the chosen way reads as ready; the green pill appears only
 * when the tool answered just now, and a failure offers the one thing to do.
 */
function ChosenVerdict(input: {
  readonly verification: CodevalancheOnboardingVerification
  readonly onVerify: () => void
  readonly renderSmallButton: (props: SmallButtonInput) => ReactNode
}) {
  const verification = input.verification
  const verified = verification.state === "verified"
  const running = verification.state === "running"
  const failed = verification.state === "failed"
  const tone: StatusTone = verified ? "success" : failed ? "warning" : "info"
  return (
    <span
      data-testid={`codevalanche-onboarding-verify-${verification.state}`}
      data-onboarding-state={verified ? "satisfied" : failed ? "attention" : "checking"}
      role="status"
      aria-live={running ? "off" : "polite"}
      className="flex shrink-0 items-center gap-2"
    >
      <StatusPill tone={tone} dot data-testid={verified ? "codevalanche-onboarding-state-satisfied" : undefined}>
        {verified
          ? studioT("studio.onboarding.models.pill.ready")
          : failed
            ? studioT("studio.onboarding.models.pill.noAnswer")
            : studioT("studio.remaining.checking")}
      </StatusPill>
      {failed && verification.retryable ? input.renderSmallButton({
        testId: "codevalanche-onboarding-verify-again",
        onClick: input.onVerify,
        children: studioT("studio.onboarding.verify.checkAgain"),
      }) : null}
    </span>
  )
}

/**
 * A way's status in the reader's words. A failed read says why in plain words
 * too; what the read itself answered stays on the technical line below.
 */
function statusSentence(status: CodevalancheOnboardingModelPathStatus): string {
  return studioT(status.lineKey, status.lineKey === "studio.onboarding.models.status.readFailed"
    ? { reason: studioT("studio.onboarding.cause.unknown") }
    : status.values)
}

/**
 * NOTHING TO CHOOSE (owner, 14 Nov 2026). The slide used to be a list of radio
 * buttons, and a first-time user had to understand five ways of running a
 * model before pressing anything. Now the guide looks first and says what it
 * found:
 *
 *   - one AI ready: "Your AI is already here", one row, Continue;
 *   - several ready: all of them, each marked connected, and one sentence
 *     saying which one the first task starts with (changed per task, later,
 *     in the message box);
 *   - none ready: one large action for the way that ships with the app, and
 *     the other ways as small choices underneath.
 *
 * A way that is not ready is never in the main list: it is a small choice
 * under "Or", and pressing it opens that one way with its one action.
 *
 * The choice is still a radio group underneath — one way is the chosen one,
 * the keyboard moves between them, a screen reader hears a group — but the
 * control is not drawn, because nothing asks to be chosen.
 *
 * ONE STATE PER ROW. The chosen row carries the live check's verdict as its
 * own status; the separate "Live check" box and the line under the list said
 * the same thing two more times.
 */
export function CodevalancheOnboardingModelsCard(input: {
  readonly view: CodevalancheOnboardingView
  readonly allChecks: readonly CodevalancheOnboardingCheck[]
  readonly evidence: CodevalancheOnboardingEvidence
  readonly targets: readonly CodevalancheOnboardingTarget[]
  readonly busyTargetKind: string | null
  readonly modelPathId: CodevalancheOnboardingModelPathId | null
  readonly modelPathStatuses: readonly CodevalancheOnboardingModelPathStatus[]
  readonly onSelectModelPath: (pathId: CodevalancheOnboardingModelPathId) => void
  readonly onModelPathAction: (pathId: CodevalancheOnboardingModelPathId, action: CodevalancheOnboardingModelPathAction) => void
  readonly verification: CodevalancheOnboardingVerification
  readonly onVerify: () => void
  readonly installProgress?: CodevalancheOnboardingInstallProgress | null
  readonly footer: ReactNode
  readonly apiKeyForm: ReactNode
  readonly renderLead: (text: string) => ReactNode
  readonly renderSmallButton: (props: SmallButtonInput) => ReactNode
  readonly renderEvidenceLine: (text: string | CodevalancheOnboardingEvidenceLine | null) => ReactNode
  readonly renderCardState: (props: {
    readonly check: CodevalancheOnboardingCheck | undefined
    readonly retry?: CodevalancheOnboardingTarget
  }) => ReactNode
}) {
  // The persisted check behind the chosen path: the sign-in inventory for the
  // subscriptions (and before a choice is made), the Local AI read for a local
  // model. The API-key path has none - the keychain row is its evidence.
  const pathCheckId = input.modelPathId === "local" ? "local_ai" : input.modelPathId === "api_key" ? null : "providers"
  const pathCheck = pathCheckId ? input.allChecks.find((check) => check.stepId === pathCheckId) : undefined
  const retryTarget = input.targets.find((target) => target.kind === "retry_check")
  // WHAT WORKS NOW FIRST (R3 F11): ready, then here-but-one-step-away, then
  // what needs installing. Rows of equal rank keep their catalogue order.
  const ordered = buildCodevalancheOnboardingModelPathRows({
    evidence: input.evidence,
    statuses: input.modelPathStatuses,
  })
  const ready = ordered.filter((option) => option.status?.state === "ready")
  const chosen = ordered.find((option) => option.id === input.modelPathId) ?? null
  const chosenReady = chosen?.status?.state === "ready"
  // "Looking" lasts until the sign-in inventory has answered for both
  // subscriptions. The key and the local model read faster; taking their
  // answer as the end of the search would say "connect your first AI" a
  // moment before a signed-in Claude turned up.
  const looking = ready.length === 0 && ordered.some((option) =>
    (option.id === "claude" || option.id === "codex") && (!option.status || option.status.state === "checking"))
  // The one way opened in full: the one the user picked from "Or", or — with
  // nothing ready and nothing picked — the first way that is one step away.
  const opened = chosen && !chosenReady
    ? chosen
    : ready.length === 0 && !looking
      ? ordered.find((option) => option.status?.state === "needs_action") ?? ordered[0] ?? null
      : null
  const installing = Boolean(input.installProgress && opened?.status?.installCliId === input.installProgress.cliId)
  const others = ordered.filter((option) => option.status?.state !== "ready" && option.id !== opened?.id)
  const startsWith = chosenReady ? chosen : null
  const title = looking
    ? studioT("studio.onboarding.models.looking.title")
    : ready.length === 0
      ? studioT("studio.onboarding.models.none.title")
      : ready.length === 1
        ? studioT("studio.onboarding.models.found.one.title")
        : studioT("studio.onboarding.models.found.many.title", { count: ready.length })
  const lead = looking
    ? studioT("studio.onboarding.models.looking.lead")
    : ready.length === 0
      ? studioT("studio.onboarding.models.none.lead")
      : ready.length === 1
        ? studioT("studio.onboarding.models.found.one.lead")
        : studioT("studio.onboarding.models.found.many.lead")
  const titleOf = (option: (typeof ordered)[number]) => "key" in option.title ? studioT(option.title.key) : option.title.text
  const radio = (option: (typeof ordered)[number]) => (
    <Input variant="bare"
      type="radio"
      name="codevalanche-onboarding-model-path"
      value={option.id}
      checked={input.modelPathId === option.id}
      onChange={() => input.onSelectModelPath(option.id)}
      className="peer sr-only"
    />
  )
  return (
    <CodevalancheOnboardingCard
      testId="codevalanche-onboarding-step-models"
      eyebrow={studioT(input.view.slide.railKey)}
      title={title}
      lead={input.renderLead(lead)}
      footer={input.footer}
    >
      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="sr-only">{studioT("studio.onboarding.models.legend")}</legend>

        {ready.length > 0 ? (
          <div className={cn("grid gap-2", ready.length > 2 ? "sm:grid-cols-2" : "grid-cols-1")}>
            {ready.map((option) => {
              const status = option.status!
              const selected = input.modelPathId === option.id
              return (
                <Card asChild padding="none" key={option.id}>
                  <label
                    data-testid={`codevalanche-onboarding-model-path-${option.id}`}
                    data-model-path-state="ready"
                    className={cn(
                      "flex cursor-pointer items-center gap-3 px-3 py-2 transition-colors duration-[var(--motion-base)] ease-[var(--ease-out)] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--codevalanche-onboarding-accent)]",
                      selected && "ring-1 ring-[var(--codevalanche-onboarding-accent)]",
                    )}
                  >
                    {radio(option)}
                    <ModelPathMark option={option} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-platform-caption font-semibold text-[var(--cv-fg)]">{titleOf(option)}</span>
                      <span
                        data-testid={`codevalanche-onboarding-model-status-${option.id}`}
                        className="block truncate text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]"
                      >
                        {selected && input.verification.state === "verified"
                          ? studioT(input.verification.headlineKey, input.verification.values)
                          : statusSentence(status)}
                      </span>
                    </span>
                    {selected
                      ? <ChosenVerdict verification={input.verification} onVerify={input.onVerify} renderSmallButton={input.renderSmallButton} />
                      : <StatusPill tone="success" dot>{studioT("studio.onboarding.models.pill.ready")}</StatusPill>}
                  </label>
                </Card>
              )
            })}
          </div>
        ) : null}

        {looking ? (
          <Card variant="inset" padding="sm" data-testid="codevalanche-onboarding-models-looking" className="flex items-center gap-3">
            <ProgressBar value={null} size="sm" label={studioT("studio.onboarding.models.status.checking")} className="flex-1" />
          </Card>
        ) : null}

        {opened ? (
          <Card asChild padding="md">
            <label
              data-testid={`codevalanche-onboarding-model-path-${opened.id}`}
              data-model-path-state={opened.status?.state ?? "checking"}
              className="flex cursor-default flex-col gap-3 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--codevalanche-onboarding-accent)]"
            >
              {radio(opened)}
              <span className="flex items-center gap-3">
                <ModelPathMark option={opened} />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-x-2">
                    <span className="text-platform-label font-semibold text-[var(--cv-fg)]">{titleOf(opened)}</span>
                    {opened.facts.length > 0 ? (
                      <span data-testid={`codevalanche-onboarding-model-facts-${opened.id}`} className="text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]">
                        {opened.facts.map((fact) => studioT(fact.key, fact.values)).join(" · ")}
                      </span>
                    ) : null}
                  </span>
                  <span className="block text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]">
                    {studioT(opened.bodyKey, "text" in opened.title ? { tool: opened.title.text } : undefined)}
                  </span>
                </span>
              </span>
              {opened.status ? (
                <span
                  data-testid={`codevalanche-onboarding-model-status-${opened.id}`}
                  className="flex flex-wrap items-center justify-between gap-2 text-platform-caption text-[var(--cv-fg-secondary)]"
                >
                  <span className="min-w-0 flex-1">{statusSentence(opened.status)}</span>
                  {/* One button per job: the key form below carries its own
                      Save, and a running install is not offered again. */}
                  {opened.status.action && opened.status.action !== "save_key" && !installing ? input.renderSmallButton({
                    testId: `codevalanche-onboarding-model-action-${opened.status.action}`,
                    busy: input.busyTargetKind === `model:${opened.status.action}`,
                    primary: true,
                    onClick: () => input.onModelPathAction(opened.id, opened.status!.action!),
                    children: studioT(resolveModelPathActionLabelKey(opened.id, opened.status.action), opened.status.values),
                  }) : null}
                </span>
              ) : null}
              {/* The install, as the installer reports it: three phases and no
                  byte count, because it publishes none. */}
              {input.installProgress && installing ? (
                <span data-testid="codevalanche-onboarding-install-progress" data-install-phase={input.installProgress.phase} className="flex flex-col gap-2">
                  <ProgressBar value={null} size="sm" label={studioT(INSTALL_PHASE_KEYS[input.installProgress.phase], opened.status?.values)} />
                  <span className="text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]">
                    {studioT(INSTALL_PHASE_KEYS[input.installProgress.phase], opened.status?.values)}
                  </span>
                </span>
              ) : null}
              {input.renderEvidenceLine(opened.status?.evidenceLine ?? null)}
              {opened.id === "api_key" && opened.status?.state !== "unavailable" ? input.apiKeyForm : null}
            </label>
          </Card>
        ) : null}

        {others.length > 0 ? (
          <div data-testid="codevalanche-onboarding-model-others" className="flex flex-wrap items-center gap-2">
            <span className="text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]">{studioT("studio.onboarding.models.or")}</span>
            {others.map((option) => (
              <label
                key={option.id}
                data-testid={`codevalanche-onboarding-model-path-${option.id}`}
                data-model-path-state={option.status?.state ?? "checking"}
                className="inline-flex h-[var(--cv-control-md)] cursor-pointer items-center gap-2 rounded-[var(--cv-radius-pill)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] pe-3 ps-2 text-platform-caption font-medium text-[var(--cv-fg)] transition-colors ui-hover-card ui-hover-surface has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--codevalanche-onboarding-accent)]"
              >
                {radio(option)}
                <ModelPathMark option={option} size="sm" />
                {titleOf(option)}
              </label>
            ))}
          </div>
        ) : null}
      </fieldset>

      {startsWith ? (
        <Card asChild variant="inset" padding="sm">
          <p data-testid="codevalanche-onboarding-model-starts-with" className="flex items-center gap-2 text-platform-caption text-[var(--cv-fg-secondary)]">
            <ModelPathMark option={startsWith} size="sm" />
            <span className="min-w-0 flex-1">
              {studioT("studio.onboarding.models.startsWith", { tool: titleOf(startsWith) })}
              {input.verification.state === "verified" && input.verification.quota ? (
                <span className="block text-platform-caption text-[var(--codevalanche-onboarding-text-muted)]" data-testid="codevalanche-onboarding-verify-quota">
                  {studioT(input.verification.quota.key, input.verification.quota.values)}
                </span>
              ) : null}
              {/* The measurement the claim rests on: the version that answered. */}
              {input.renderEvidenceLine(startsWith.status?.evidenceLine ?? null)}
            </span>
          </p>
        </Card>
      ) : null}
      {/* A failed verdict says why in full, under the rows, in the tool's own terms. */}
      {chosenReady && input.verification.state === "failed" ? (
        <p data-testid="codevalanche-onboarding-verify-reason" role="status" className="text-platform-caption text-[var(--cv-fg-secondary)]">
          {studioT(input.verification.headlineKey, input.verification.values)}
        </p>
      ) : null}
      {/* The persisted check speaks only when it has something to ask for: a
          read that failed, or a way that still needs a step. A satisfied one is
          already the row above. */}
      {pathCheck && pathCheck.state !== "satisfied" && !chosenReady ? input.renderCardState({
        check: pathCheck,
        retry: retryTarget,
      }) : null}
    </CodevalancheOnboardingCard>
  )
}
