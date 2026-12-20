/**
 * The one way the mounted onboarding tests build a card: the REAL model
 * behind the REAL component, with every prop the five cards need.
 *
 * Shared so a prop added to the cards is added here once, and every screen's
 * test picks it up rather than crashing on `undefined.find`.
 */

import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ts from "typescript"

import { buildCodevalancheOnboardingChecks } from "../../lib/desktop/onboarding/codevalancheOnboardingChecks.ts"
import {
  createEmptyCodevalancheOnboardingEvidence,
  type CodevalancheOnboardingEvidence,
} from "../../lib/desktop/onboarding/codevalancheOnboardingEvidence.ts"
import {
  resolveCodevalancheOnboardingFirstTaskModelState,
  resolveCodevalancheOnboardingFirstTaskPlan,
  type CodevalancheOnboardingFirstTaskModelState,
  type CodevalancheOnboardingFirstTaskPlan,
} from "../../lib/desktop/onboarding/codevalancheOnboardingFirstTask.ts"
import {
  buildCodevalancheOnboardingImportRows,
  createEmptyCodevalancheOnboardingImportEvidence,
  type CodevalancheOnboardingImportEvidence,
} from "../../lib/desktop/onboarding/codevalancheOnboardingImport.ts"
import { buildCodevalancheOnboardingView } from "../../lib/desktop/onboarding/codevalancheOnboardingMachine.ts"
import {
  CODEVALANCHE_ONBOARDING_DEFAULT_API_KEY_PROVIDER_ID,
  createCodevalancheOnboardingVerification,
  resolveCodevalancheOnboardingModelPathStatuses,
  type CodevalancheOnboardingModelPathId,
  type CodevalancheOnboardingVerification,
} from "../../lib/desktop/onboarding/codevalancheOnboardingModelPath.ts"
import {
  createCodevalancheOnboardingProgress,
  recordCodevalancheOnboardingStepVisited,
  type CodevalancheOnboardingProgress,
} from "../../lib/desktop/onboarding/codevalancheOnboardingProgress.ts"
import type { CodevalancheOnboardingSlideId } from "../../lib/desktop/onboarding/codevalancheOnboardingSteps.ts"
import { buildCodevalancheOnboardingTargets } from "../../lib/desktop/onboarding/codevalancheOnboardingTargets.ts"

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
export const FIXTURE_NOW = "2026-08-24T09:00:00.000Z"

const nodeRequire = createRequire(import.meta.url)
const moduleCache = new Map<string, Record<string, unknown>>()

function resolveLocalModulePath(fromFile: string, specifier: string): string | null {
  let base: string
  if (specifier.startsWith("@/")) base = path.join(REPO_ROOT, specifier.slice(2))
  else if (specifier.startsWith(".")) base = path.resolve(path.dirname(fromFile), specifier)
  else return null
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, base.replace(/\.ts$/, ".tsx"), path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
    if (!existsSync(candidate) || candidate.endsWith(path.sep)) continue
    try {
      readFileSync(candidate)
      return candidate
    } catch {
      continue
    }
  }
  return null
}

export function loadLocalModule(absolutePath: string): Record<string, unknown> {
  const cached = moduleCache.get(absolutePath)
  if (cached) return cached
  const compiled = ts.transpileModule(readFileSync(absolutePath, "utf8"), {
    compilerOptions: {
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: absolutePath,
  }).outputText
  const record = { exports: {} as Record<string, unknown> }
  moduleCache.set(absolutePath, record.exports)
  const runtimeRequire = (specifier: string) => {
    const local = resolveLocalModulePath(absolutePath, specifier)
    if (local?.endsWith(".json")) return nodeRequire(local)
    return local ? loadLocalModule(local) : nodeRequire(specifier)
  }
  try {
    new Function("require", "module", "exports", compiled)(runtimeRequire, record, record.exports)
  } catch (error) {
    moduleCache.delete(absolutePath)
    throw error
  }
  moduleCache.set(absolutePath, record.exports)
  return record.exports
}

export function loadOnboardingCard() {
  return loadLocalModule(
    path.join(REPO_ROOT, "app/studio/_components/onboarding/CodevalancheOnboardingCards.tsx"),
  ).CodevalancheOnboardingSlideCard as (input: Record<string, unknown>) => unknown
}

export type OnboardingCardFixture = {
  readonly slideId: CodevalancheOnboardingSlideId
  readonly evidence?: CodevalancheOnboardingEvidence
  readonly progress?: CodevalancheOnboardingProgress
  readonly busyTargetKind?: string | null
  readonly modelPathId?: CodevalancheOnboardingModelPathId | null
  readonly storedSecretProviderIds?: readonly string[] | null
  readonly secureSecretsAvailable?: boolean
  readonly apiKeyProviderId?: string
  readonly verification?: CodevalancheOnboardingVerification
  readonly importEvidence?: CodevalancheOnboardingImportEvidence
  readonly importBusySourceId?: string | null
  readonly sampleProjectPath?: string | null
  readonly selectedWorkspaceId?: string | null
  readonly firstTaskPlan?: CodevalancheOnboardingFirstTaskPlan
  readonly firstTaskModelState?: CodevalancheOnboardingFirstTaskModelState
  readonly projectBusy?: "pick" | "sample" | null
  readonly firstTaskBusy?: boolean
  readonly installProgress?: { readonly cliId: "claude" | "codex"; readonly phase: "validating" | "updating" | "rechecking" } | null
  readonly busy?: boolean
  readonly handlers?: Partial<Record<string, (...args: unknown[]) => unknown>>
}

export function buildOnboardingCardProps(input: OnboardingCardFixture): Record<string, unknown> {
  const evidence = input.evidence ?? createEmptyCodevalancheOnboardingEvidence()
  const progress = recordCodevalancheOnboardingStepVisited(
    input.progress ?? createCodevalancheOnboardingProgress(),
    input.slideId,
    FIXTURE_NOW,
  )
  const view = buildCodevalancheOnboardingView({ progress, evidence })
  const checks = buildCodevalancheOnboardingChecks({ evidence, progress })
  const apiKeyProviderId = input.apiKeyProviderId ?? CODEVALANCHE_ONBOARDING_DEFAULT_API_KEY_PROVIDER_ID
  const noop = () => {}
  const handlers = input.handlers ?? {}
  const modelPathStatuses = resolveCodevalancheOnboardingModelPathStatuses({
    evidence,
    storedSecretProviderIds: input.storedSecretProviderIds ?? null,
    apiKeyProviderId,
    secureSecretsAvailable: input.secureSecretsAvailable ?? true,
  })
  const verification = input.verification ?? createCodevalancheOnboardingVerification(input.modelPathId ? "not_run" : "no_choice")
  return {
    slideId: input.slideId,
    view,
    allChecks: checks,
    evidence,
    targets: view.slide.checkIds.flatMap((checkId) => buildCodevalancheOnboardingTargets(checkId, evidence)),
    busyTargetKind: input.busyTargetKind ?? null,
    installProgress: input.installProgress ?? null,
    busy: input.busy ?? false,
    onResumeLater: handlers.onResumeLater ?? noop,
    modelPathId: input.modelPathId ?? null,
    modelPathStatuses,
    apiKeyProviderId,
    onSelectModelPath: handlers.onSelectModelPath ?? noop,
    onSelectApiKeyProvider: handlers.onSelectApiKeyProvider ?? noop,
    onSaveApiKey: handlers.onSaveApiKey ?? (async () => true),
    onModelPathAction: handlers.onModelPathAction ?? noop,
    verification,
    onVerify: handlers.onVerify ?? noop,
    sampleProjectPath: input.sampleProjectPath ?? null,
    projectBusy: input.projectBusy ?? null,
    onChooseFolder: handlers.onChooseFolder ?? noop,
    onCreateSampleProject: handlers.onCreateSampleProject ?? noop,
    importEvidence: input.importEvidence ?? createEmptyCodevalancheOnboardingImportEvidence(),
    importRows: buildCodevalancheOnboardingImportRows(input.importEvidence ?? createEmptyCodevalancheOnboardingImportEvidence()),
    importBusySourceId: input.importBusySourceId ?? null,
    importAutosyncBusy: false,
    onRunImport: handlers.onRunImport ?? noop,
    onSetImportAutosync: handlers.onSetImportAutosync ?? noop,
    firstTaskPlan: input.firstTaskPlan ?? resolveCodevalancheOnboardingFirstTaskPlan({
      selectedWorkspaceId: input.selectedWorkspaceId ?? null,
      selectedPath: evidence.project.selectedPath,
      sampleProjectPath: input.sampleProjectPath ?? null,
    }),
    // R3 F4: the same rule the overlay applies to "Start this task".
    firstTaskModelState: input.firstTaskModelState ?? resolveCodevalancheOnboardingFirstTaskModelState({
      statuses: modelPathStatuses,
      verified: verification.state === "verified",
    }),
    firstTaskBusy: input.firstTaskBusy ?? false,
    onStartFirstTask: handlers.onStartFirstTask ?? noop,
    onTarget: handlers.onTarget ?? noop,
    onBack: handlers.onBack ?? noop,
    onContinue: handlers.onContinue ?? noop,
    onSkip: handlers.onSkip ?? noop,
    onJump: handlers.onJump ?? noop,
  }
}

export function renderOnboardingCard(input: OnboardingCardFixture): string {
  const Card = loadOnboardingCard()
  return renderToStaticMarkup(createElement(Card, buildOnboardingCardProps(input) as never))
}
