/**
 * Where models run — the four ways, what each one looks like on THIS machine,
 * and the live probe that decides whether the chosen one actually works.
 *
 * THE FOUR PATHS ARE PRODUCT DOORS THAT ALREADY EXIST. A Claude subscription
 * is Claude Code's own sign-in; a ChatGPT subscription is Codex's; an API key
 * is the encrypted secrets bridge plus the provider row in Settings; a local
 * model is the Local AI download the Rust hardware authority has already
 * judged. This module names the four and projects the machine's state onto
 * them. It implements none of them, and it never invents a fifth.
 *
 * THE VERIFICATION IS A PROBE, NOT A MEMORY. `resolveCodevalancheOnboardingVerification`
 * reads the bodies of the same endpoints Settings uses to say "connected":
 * the Claude auth route after a live `refresh`, the Codex auth route after a
 * `refresh`, the provider status route (which asks the provider's endpoint
 * for its model list), and the Local AI route. `verified` is returned from
 * exactly one shape per path — a positive answer, in the body, from the read
 * that just happened. Everything else is `failed` with the reason, or
 * `not_run`. There is no branch that consults a stored flag.
 *
 * WHY THE COPY IS KEYS. Every line this module produces is a localization key
 * plus its values. The card translates; this module can be tested without a
 * translator and the bundles can be audited without reading this file.
 *
 * THAT RULE ONCE HAD A HOLE, AND IT WAS `evidenceLine`. Until 2026-09-05 the
 * evidence line under each headline was an interpolated STRING, and the strings
 * were English sentences this module wrote: "Claude Code 2.1.0: signed in",
 * "free space unmeasured", "engine answering", "plan max". They were rendered
 * on the models slide and the verify slide under a headline that DID translate,
 * so a Romanian user read a Romanian sentence with an English line beneath it.
 * The monospace face those lines are set in is a claim that they are quotations
 * of machine state — and the version number and the account really are — but
 * the connecting words were Codevalanche's, and Codevalanche's words translate.
 * `evidenceLine` is now a list of SEGMENTS: each one is either a QUOTE of text
 * this module did not author (a tool's name, a version, a byte count, the
 * provider's own status word) or a PHRASE it did author, carried as a key. The
 * card translates the second kind and prints the first untouched.
 */

import type { CodevalancheStudioLocaleKey } from "../../localization/codevalancheStudioLocaleKeys.ts"
import { localAiApplicationError } from "../codevalancheDesktopLocalAiErrors.ts"
import {
  resolveCodevalancheProviderDriverAlias,
  type CodevalancheProviderDriverId,
} from "../../ai/providerIdentity.ts"
import {
  findCodevalancheHarness,
  resolveDefaultCodevalancheHarnessForDriver,
  type CodevalancheHarnessId,
} from "../../ai/codevalancheHarnessRegistry.ts"
import { CODEVALANCHE_DESKTOP_SECRET_PROVIDERS } from "../codevalancheDesktopSecretsClient.ts"
import { isCodevalancheDesktopLocalAiLaunchOfferable } from "../local-models/codevalancheDesktopLocalAiLaunchQualification.ts"
import {
  codevalancheEvidenceLine as line,
  codevalancheEvidencePhrase as phrase,
  codevalancheEvidenceQuote as quote,
  type CodevalancheOnboardingEvidenceLine,
} from "./codevalancheOnboardingEvidenceLine.ts"
import {
  formatCodevalancheOnboardingBytes,
  formatCodevalancheOnboardingMemoryBytes,
  type CodevalancheOnboardingDetectedCliEvidence,
  type CodevalancheOnboardingEvidence,
  type CodevalancheOnboardingHarnessId,
} from "./codevalancheOnboardingEvidence.ts"
import { readCodevalancheOnboardingDetectedClis } from "./codevalancheOnboardingSources.ts"

/** The four ways every new user is offered, whatever is on the computer. */
export const CODEVALANCHE_ONBOARDING_MODEL_PATH_IDS = ["claude", "codex", "api_key", "local"] as const

/**
 * The ways offered ONLY when the CLI is already on this computer (R3 F11): a
 * person who has Gemini CLI, Kimi or ZCode installed and signed in was told
 * nothing about it. They are never offered to someone who does not have them —
 * the walk does not send a new user off to install a niche CLI.
 */
const CODEVALANCHE_ONBOARDING_DETECTED_MODEL_PATH_IDS = ["gemini", "kimi", "zcode"] as const

type CodevalancheOnboardingCoreModelPathId = (typeof CODEVALANCHE_ONBOARDING_MODEL_PATH_IDS)[number]
type CodevalancheOnboardingDetectedModelPathId = (typeof CODEVALANCHE_ONBOARDING_DETECTED_MODEL_PATH_IDS)[number]
export type CodevalancheOnboardingModelPathId = CodevalancheOnboardingCoreModelPathId | CodevalancheOnboardingDetectedModelPathId

export function isCodevalancheOnboardingModelPathId(value: unknown): value is CodevalancheOnboardingModelPathId {
  return typeof value === "string"
    && ((CODEVALANCHE_ONBOARDING_MODEL_PATH_IDS as readonly string[]).includes(value)
      || (CODEVALANCHE_ONBOARDING_DETECTED_MODEL_PATH_IDS as readonly string[]).includes(value))
}

export type CodevalancheOnboardingModelPathOption = {
  readonly id: CodevalancheOnboardingCoreModelPathId
  /** The sign-in tool behind the path, when there is one. */
  readonly harnessId: CodevalancheOnboardingHarnessId | null
  readonly titleKey: CodevalancheStudioLocaleKey
  readonly bodyKey: CodevalancheStudioLocaleKey
}

export const CODEVALANCHE_ONBOARDING_MODEL_PATH_OPTIONS: readonly CodevalancheOnboardingModelPathOption[] = [
  {
    id: "claude",
    harnessId: "claude-code",
    titleKey: "studio.onboarding.models.claude.title",
    bodyKey: "studio.onboarding.models.claude.body",
  },
  {
    id: "codex",
    harnessId: "codex",
    titleKey: "studio.onboarding.models.codex.title",
    bodyKey: "studio.onboarding.models.codex.body",
  },
  {
    id: "api_key",
    harnessId: null,
    titleKey: "studio.onboarding.models.apiKey.title",
    bodyKey: "studio.onboarding.models.apiKey.body",
  },
  {
    id: "local",
    harnessId: null,
    titleKey: "studio.onboarding.models.local.title",
    bodyKey: "studio.onboarding.models.local.body",
  },
]

// ---------------------------------------------------------------------------
// API keys: which program runs them
// ---------------------------------------------------------------------------

/**
 * The program that runs a provider's key on this computer.
 *
 * WHY THE WALK HAS TO ASK (R3 F3, 25 Sep 2026). A key is not a model. An
 * Anthropic, DeepSeek, Z.ai or Moonshot key runs through Claude Code, a Gemini
 * key through Gemini CLI, and only OpenAI, xAI and Meta keys through the Codex
 * that ships with Codevalanche. The walk used to tick "Anthropic accepted the
 * key" on a machine with no Claude Code, and the composer then refused every
 * model. The answer comes from the harness registry's own default for the
 * driver — the same table the run route honours — so this cannot drift from
 * what actually executes.
 */
export type CodevalancheOnboardingApiKeyRunner = {
  readonly harnessId: CodevalancheHarnessId
  /** The program's own name, quoted in the copy ("Claude Code", "Codex"). */
  readonly label: string
  /** The CLI Codevalanche can install in place, when it can. */
  readonly installCliId: "claude" | null
  /** Ships with Codevalanche, so it is on every computer that has the app. */
  readonly bundled: boolean
}

export function resolveCodevalancheOnboardingApiKeyRunner(providerId: string): CodevalancheOnboardingApiKeyRunner | null {
  const harnessId = resolveDefaultCodevalancheHarnessForDriver(providerId)
  if (!harnessId) return null
  const descriptor = findCodevalancheHarness(harnessId)
  if (!descriptor || descriptor.integration !== "integrated" || descriptor.packagedAvailability === "development_only") {
    return null
  }
  const cliId = descriptor.version.cliId
  return {
    harnessId,
    label: descriptor.label,
    installCliId: cliId === "claude" ? cliId : null,
    bundled: descriptor.packagedAvailability === "bundled",
  }
}

/**
 * The API-key providers the walk offers: the secrets bridge's list, minus every
 * provider no program here can run a coding task with (OpenRouter has no model
 * catalogue; "Groq (speech)" feeds dictation, not chat), with the providers the
 * bundled Codex runs listed first because they work with nothing else
 * installed. A key saved here still lands exactly where Settings puts it.
 */
export const CODEVALANCHE_ONBOARDING_API_KEY_PROVIDERS = CODEVALANCHE_DESKTOP_SECRET_PROVIDERS
  .filter((provider) => resolveCodevalancheOnboardingApiKeyRunner(provider.providerId) !== null)
  .map((provider, index) => ({ provider, index }))
  .sort((left, right) => {
    const bundled = (providerId: string) => resolveCodevalancheOnboardingApiKeyRunner(providerId)?.bundled ? 0 : 1
    return bundled(left.provider.providerId) - bundled(right.provider.providerId) || left.index - right.index
  })
  .map(({ provider }) => provider)

/** OpenAI: its key runs through the Codex that ships with Codevalanche. */
export const CODEVALANCHE_ONBOARDING_DEFAULT_API_KEY_PROVIDER_ID = "openai"

/** A stored choice the walk no longer offers falls back to the default. */
export function normalizeCodevalancheOnboardingApiKeyProviderId(providerId: string | null | undefined): string {
  const trimmed = providerId?.trim() ?? ""
  return CODEVALANCHE_ONBOARDING_API_KEY_PROVIDERS.some((provider) => provider.providerId === trimmed)
    ? trimmed
    : CODEVALANCHE_ONBOARDING_DEFAULT_API_KEY_PROVIDER_ID
}

function describeCodevalancheOnboardingApiKeyProvider(providerId: string): string {
  return CODEVALANCHE_DESKTOP_SECRET_PROVIDERS.find((entry) => entry.providerId === providerId)?.label
    ?? providerId
}

/**
 * Whether the program that runs a provider's keys is on this computer, as the
 * walk's inventory reads it. Null while that is not known.
 */
export function isCodevalancheOnboardingApiKeyRunnerInstalled(
  evidence: CodevalancheOnboardingEvidence,
  providerId: string,
): boolean | null {
  const runner = resolveCodevalancheOnboardingApiKeyRunner(providerId)
  if (!runner) return false
  const installed = readRunnerInstalled(evidence, runner)
  return typeof installed === "boolean" ? installed : null
}

/**
 * Whether the program behind a key is on this computer, read from the same
 * inventory the rows above it read. `unknown` while the inventory has not
 * answered, `failed` when it could not.
 */
function readRunnerInstalled(
  evidence: CodevalancheOnboardingEvidence,
  runner: CodevalancheOnboardingApiKeyRunner,
): boolean | "unknown" | "failed" {
  const providers = evidence.providers
  if (providers.state === "failed") return "failed"
  if (providers.state !== "read") return "unknown"
  if (runner.harnessId === "claude-code" || runner.harnessId === "codex") {
    return providers.harnesses.find((harness) => harness.harnessId === runner.harnessId)?.installed ?? false
  }
  const cliId = findCodevalancheHarness(runner.harnessId)?.version.cliId ?? null
  return (providers.detectedClis ?? []).find((cli) => cli.cliId === cliId)?.installed ?? false
}

// ---------------------------------------------------------------------------
// What each path looks like on this machine
// ---------------------------------------------------------------------------

type CodevalancheOnboardingModelPathState =
  /** A read is in flight. Never an offer, never a refusal. */
  | "checking"
  /** Observed positive. The models slide may say so; only the verify slide ticks. */
  | "ready"
  /** Something is missing and the user can act on it here. */
  | "needs_action"
  /** Cannot be offered on this machine or in this window. Says why. */
  | "unavailable"
  /** The read itself failed. */
  | "error"

export type CodevalancheOnboardingModelPathAction =
  | "sign_in"
  | "open_settings"
  | "download"
  | "save_key"
  | "retry"
  /** Install the program the row needs, in place (R3 F2/F3). */
  | "install"

export type CodevalancheOnboardingModelPathStatus = {
  readonly pathId: CodevalancheOnboardingModelPathId
  readonly state: CodevalancheOnboardingModelPathState
  readonly lineKey: CodevalancheStudioLocaleKey
  readonly values: Readonly<Record<string, string | number>>
  /** The measured fact, quoted. Null when nothing was measured. */
  readonly evidenceLine: CodevalancheOnboardingEvidenceLine | null
  /** The one action the row leads with, or null when there is nothing to press. */
  readonly action: CodevalancheOnboardingModelPathAction | null
  /**
   * With `action: "install"`, the CLI the bridge installs. `values.tool`
   * carries its name for the button and the sentences around it.
   */
  readonly installCliId?: "claude"
}

export type CodevalancheOnboardingModelPathContext = {
  readonly evidence: CodevalancheOnboardingEvidence
  /** Provider ids with a stored secret, null while the list is unread, "failed" when it could not be read. */
  readonly storedSecretProviderIds: readonly string[] | null | "failed"
  readonly apiKeyProviderId: string
  /** False in a window with no encrypted keychain bridge (a browser tab). */
  readonly secureSecretsAvailable: boolean
}

export function resolveCodevalancheOnboardingModelPathStatus(
  pathId: CodevalancheOnboardingModelPathId,
  context: CodevalancheOnboardingModelPathContext,
): CodevalancheOnboardingModelPathStatus {
  switch (pathId) {
    case "claude": return resolveHarnessPath("claude", "claude-code", context)
    case "codex": return resolveHarnessPath("codex", "codex", context)
    case "api_key": return resolveApiKeyPath(context)
    case "local": return resolveLocalPath(context)
    case "gemini":
    case "kimi":
    case "zcode":
      return resolveDetectedCliPath(pathId, context)
  }
}

/**
 * The four ways everyone is offered, then one row for each other CLI this
 * computer actually has. A CLI that is not installed has no row at all.
 */
export function resolveCodevalancheOnboardingModelPathStatuses(
  context: CodevalancheOnboardingModelPathContext,
): readonly CodevalancheOnboardingModelPathStatus[] {
  const detected = listCodevalancheOnboardingDetectedClis(context.evidence)
    .filter((cli) => cli.installed)
    .map((cli) => cli.cliId)
  return [...CODEVALANCHE_ONBOARDING_MODEL_PATH_IDS, ...detected].map((pathId) =>
    resolveCodevalancheOnboardingModelPathStatus(pathId, context))
}

function listCodevalancheOnboardingDetectedClis(
  evidence: CodevalancheOnboardingEvidence,
): readonly CodevalancheOnboardingDetectedCliEvidence[] {
  return evidence.providers.state === "read" ? evidence.providers.detectedClis ?? [] : []
}

// ---------------------------------------------------------------------------
// Order: what works now first
// ---------------------------------------------------------------------------

/**
 * Where a row sits on the slide (R3 F11). What works now comes first; then
 * what is on this computer and needs one step (sign in, check again, a
 * download already running); then what needs something installed or set up;
 * last, what cannot be offered here. "Claude — not installed" used to sit
 * above "ChatGPT — installed, needs sign-in" only because of catalogue order.
 * Rows of equal rank keep their catalogue order.
 */
function rankCodevalancheOnboardingModelPathStatus(
  status: Pick<CodevalancheOnboardingModelPathStatus, "state" | "action"> | null | undefined,
): number {
  if (!status) return 2
  switch (status.state) {
    case "ready": return 0
    case "needs_action":
      return status.action === "sign_in" || status.action === "retry" || status.action === null ? 1 : 2
    case "checking": return 2
    case "error":
    case "unavailable":
      return 3
  }
}

export type CodevalancheOnboardingModelPathRow = {
  readonly id: CodevalancheOnboardingModelPathId
  /** The provider the row's mark is drawn from, or null for a glyph-less row. */
  readonly iconProviderId: CodevalancheProviderDriverId | null
  /** A translated title, or — for a detected CLI — its own name, quoted. */
  readonly title: { readonly key: CodevalancheStudioLocaleKey } | { readonly text: string }
  readonly bodyKey: CodevalancheStudioLocaleKey
  readonly status: CodevalancheOnboardingModelPathStatus | null
  /**
   * What the way needs, said beside its title so it is read BEFORE the row is
   * chosen (R3 F5, lot C · C2). Only the free local model has any: its download
   * size and the RAM the catalog names. The card joins them with " · ".
   */
  readonly facts: readonly CodevalancheOnboardingModelPathFact[]
}

type CodevalancheOnboardingModelPathFact = {
  readonly key: CodevalancheStudioLocaleKey
  readonly values: Readonly<Record<string, string | number>>
}

/**
 * The free local model's needs, for its row title (R3 F5, lot C · C2).
 *
 * The size used to appear only in the status line under the row, and the RAM
 * need nowhere in the walk: a person on a 16 GB laptop chose "Free model on
 * this computer" and met "64GB RAM recommended" only in Settings, after a
 * 15 GB download. Both are now said beside the title, where the choice is
 * made. Nothing is said once a local model is installed (there is nothing
 * left to download), and a figure the catalog does not give is left out
 * rather than guessed.
 */
function describeCodevalancheOnboardingLocalStarterNeeds(
  localAi: CodevalancheOnboardingEvidence["localAi"],
): readonly CodevalancheOnboardingModelPathFact[] {
  if (localAi.installedModelCount > 0) return []
  // Nothing is offered where it cannot start, so there is no download to size.
  if (!isCodevalancheDesktopLocalAiLaunchOfferable(localAi.starterLaunch)) return []
  const facts: CodevalancheOnboardingModelPathFact[] = []
  const sizeBytes = localAi.starterModelSizeBytes
  const size = typeof sizeBytes === "number" && sizeBytes > 0 ? formatCodevalancheOnboardingBytes(sizeBytes) : null
  if (size) facts.push({ key: "studio.onboarding.models.local.downloadSize", values: { size } })
  const memory = localAi.starterModelMemory
  const memoryLabel = memory && memory.bytes > 0 ? formatCodevalancheOnboardingMemoryBytes(memory.bytes) : null
  if (memory && memoryLabel) {
    facts.push({
      key: memory.kind === "minimum"
        ? "studio.onboarding.models.local.memoryMinimum"
        : "studio.onboarding.models.local.memoryRecommended",
      values: { memory: memoryLabel },
    })
  }
  return facts
}

/** The rows the models slide lists, in the order it lists them. */
export function buildCodevalancheOnboardingModelPathRows(input: {
  readonly evidence: CodevalancheOnboardingEvidence
  readonly statuses: readonly CodevalancheOnboardingModelPathStatus[]
}): readonly CodevalancheOnboardingModelPathRow[] {
  const statusOf = (id: CodevalancheOnboardingModelPathId) =>
    input.statuses.find((entry) => entry.pathId === id) ?? null
  const core: CodevalancheOnboardingModelPathRow[] = CODEVALANCHE_ONBOARDING_MODEL_PATH_OPTIONS.map((option) => ({
    id: option.id,
    iconProviderId: option.harnessId === "claude-code" ? "anthropic-cli" : option.harnessId === "codex" ? "codex" : null,
    title: { key: option.titleKey },
    bodyKey: option.bodyKey,
    status: statusOf(option.id),
    facts: option.id === "local" ? describeCodevalancheOnboardingLocalStarterNeeds(input.evidence.localAi) : [],
  }))
  const detected: CodevalancheOnboardingModelPathRow[] = listCodevalancheOnboardingDetectedClis(input.evidence)
    .filter((cli) => cli.installed)
    .map((cli) => ({
      id: cli.cliId,
      iconProviderId: resolveCodevalancheProviderDriverAlias(cli.providerId),
      title: { text: cli.label },
      bodyKey: "studio.onboarding.models.detected.body",
      status: statusOf(cli.cliId),
      facts: [],
    }))
  return [...core, ...detected]
    .map((row, index) => ({ row, index }))
    .sort((left, right) =>
      rankCodevalancheOnboardingModelPathStatus(left.row.status) - rankCodevalancheOnboardingModelPathStatus(right.row.status)
      || left.index - right.index)
    .map(({ row }) => row)
}

function resolveHarnessPath(
  pathId: "claude" | "codex",
  harnessId: CodevalancheOnboardingHarnessId,
  context: CodevalancheOnboardingModelPathContext,
): CodevalancheOnboardingModelPathStatus {
  const providers = context.evidence.providers
  if (providers.state === "unread" || providers.state === "reading") {
    return { pathId, state: "checking", lineKey: "studio.onboarding.models.status.checking", values: {}, evidenceLine: null, action: null }
  }
  if (providers.state === "failed") {
    return {
      pathId,
      state: "error",
      lineKey: "studio.onboarding.models.status.readFailed",
      values: {},
      evidenceLine: line(quote(providers.error)),
      action: "retry",
    }
  }
  const harness = providers.harnesses.find((entry) => entry.harnessId === harnessId)
  if (!harness || !harness.installed) {
    const evidenceLine = harness
      ? line(quote(harness.label), phrase("studio.onboarding.evidence.notInstalled"))
      : null
    // Claude Code does not ship with Codevalanche, so on a new computer this is
    // the normal case, not a fault (R3 F2). The row offers the install the
    // Settings "Installed CLIs" panel already runs, right here, instead of
    // sending the user to the bottom of AI Providers. Codex ships with the
    // app, so a missing Codex is a broken install and Settings is where it is
    // repaired.
    if (pathId === "claude") {
      return {
        pathId,
        state: "needs_action",
        lineKey: "studio.onboarding.models.status.toolNotInstalled",
        values: { tool: "Claude Code" },
        evidenceLine,
        action: "install",
        installCliId: "claude",
      }
    }
    return {
      pathId,
      state: "needs_action",
      lineKey: "studio.onboarding.models.status.notInstalled",
      values: {},
      evidenceLine,
      action: "open_settings",
    }
  }
  const version = harness.version ? ` ${harness.version}` : ""
  const named = quote(`${harness.label}${version}`)
  if (harness.signedIn && !providers.stale) {
    return {
      pathId,
      state: "ready",
      lineKey: harness.accountRef
        ? "studio.onboarding.models.status.signedInAs"
        : "studio.onboarding.models.status.signedIn",
      values: { account: harness.accountRef ?? "" },
      evidenceLine: line(named, phrase("studio.onboarding.evidence.signedIn")),
      action: null,
    }
  }
  if (harness.signedIn && providers.stale) {
    return {
      pathId,
      state: "needs_action",
      lineKey: "studio.onboarding.models.status.lastSeenSignedIn",
      values: {},
      evidenceLine: line(named, phrase("studio.onboarding.evidence.cachedReading")),
      action: "retry",
    }
  }
  return {
    pathId,
    state: "needs_action",
    lineKey: "studio.onboarding.models.status.installedNotSignedIn",
    values: {},
    evidenceLine: line(named, phrase("studio.onboarding.evidence.notSignedIn")),
    action: "sign_in",
  }
}

/**
 * A green row here means the key can run a model on this computer NOW (R3 F3):
 * the key is in the keychain AND the program that runs that provider's keys is
 * installed. A stored key whose program is missing says which program, and
 * offers to install it where Codevalanche can.
 */
function resolveApiKeyPath(context: CodevalancheOnboardingModelPathContext): CodevalancheOnboardingModelPathStatus {
  const provider = describeCodevalancheOnboardingApiKeyProvider(context.apiKeyProviderId)
  if (!context.secureSecretsAvailable) {
    return {
      pathId: "api_key",
      state: "unavailable",
      lineKey: "studio.onboarding.models.status.keychainUnavailable",
      values: {},
      evidenceLine: null,
      action: null,
    }
  }
  const runner = resolveCodevalancheOnboardingApiKeyRunner(context.apiKeyProviderId)
  if (!runner) {
    return { pathId: "api_key", state: "unavailable", lineKey: "studio.onboarding.models.status.keyNotForChat", values: { provider }, evidenceLine: null, action: null }
  }
  if (context.storedSecretProviderIds === null) {
    return { pathId: "api_key", state: "checking", lineKey: "studio.onboarding.models.status.checking", values: {}, evidenceLine: null, action: null }
  }
  if (context.storedSecretProviderIds === "failed") {
    return { pathId: "api_key", state: "error", lineKey: "studio.onboarding.models.status.readFailed", values: {}, evidenceLine: null, action: "retry" }
  }
  const installed = readRunnerInstalled(context.evidence, runner)
  const stored = context.storedSecretProviderIds.includes(context.apiKeyProviderId)
  const needsTool = (): CodevalancheOnboardingModelPathStatus => ({
    pathId: "api_key",
    state: "needs_action",
    lineKey: "studio.onboarding.models.status.keyNeedsTool",
    values: { provider, tool: runner.label },
    evidenceLine: line(quote(runner.label), phrase("studio.onboarding.evidence.notInstalled")),
    ...(runner.installCliId
      ? { action: "install" as const, installCliId: runner.installCliId }
      : { action: "open_settings" as const }),
  })
  if (stored) {
    if (installed === "unknown") {
      return { pathId: "api_key", state: "checking", lineKey: "studio.onboarding.models.status.checking", values: {}, evidenceLine: null, action: null }
    }
    if (installed === "failed") {
      return {
        pathId: "api_key",
        state: "error",
        lineKey: "studio.onboarding.models.status.readFailed",
        values: {},
        evidenceLine: line(quote(context.evidence.providers.error)),
        action: "retry",
      }
    }
    if (!installed) return needsTool()
    return {
      pathId: "api_key",
      state: "ready",
      lineKey: "studio.onboarding.models.status.keyStored",
      values: { provider },
      evidenceLine: line(quote(provider), phrase("studio.onboarding.evidence.keyInKeychain"), quote(runner.label)),
      action: null,
    }
  }
  // No key yet. Say up front when the key would need a program that is not
  // here, rather than taking the key and failing later in the composer.
  if (installed === false) return needsTool()
  return {
    pathId: "api_key",
    state: "needs_action",
    lineKey: "studio.onboarding.models.status.noKey",
    values: { provider },
    evidenceLine: null,
    action: "save_key",
  }
}

/**
 * A CLI beyond Claude Code and Codex, offered only because it is here. Ready
 * uses the start screen's rule (the CLI qualifies AND its provider is ready),
 * and a cached reading is a memory, exactly as on the Claude and ChatGPT rows.
 */
function resolveDetectedCliPath(
  pathId: CodevalancheOnboardingDetectedModelPathId,
  context: CodevalancheOnboardingModelPathContext,
): CodevalancheOnboardingModelPathStatus {
  const providers = context.evidence.providers
  if (providers.state === "unread" || providers.state === "reading") {
    return { pathId, state: "checking", lineKey: "studio.onboarding.models.status.checking", values: {}, evidenceLine: null, action: null }
  }
  if (providers.state === "failed") {
    return {
      pathId,
      state: "error",
      lineKey: "studio.onboarding.models.status.readFailed",
      values: {},
      evidenceLine: line(quote(providers.error)),
      action: "retry",
    }
  }
  const cli = (providers.detectedClis ?? []).find((entry) => entry.cliId === pathId)
  if (!cli || !cli.installed) {
    return {
      pathId,
      state: "unavailable",
      lineKey: "studio.onboarding.models.status.notInstalled",
      values: {},
      evidenceLine: null,
      action: null,
    }
  }
  const named = quote(cli.version ? `${cli.label} ${cli.version}` : cli.label)
  if (cli.ready && !providers.stale) {
    return {
      pathId,
      state: "ready",
      lineKey: "studio.onboarding.models.status.signedIn",
      values: {},
      evidenceLine: line(named, phrase("studio.onboarding.evidence.signedIn")),
      action: null,
    }
  }
  if (cli.ready) {
    return {
      pathId,
      state: "needs_action",
      lineKey: "studio.onboarding.models.status.lastSeenSignedIn",
      values: {},
      evidenceLine: line(named, phrase("studio.onboarding.evidence.cachedReading")),
      action: "retry",
    }
  }
  return {
    pathId,
    state: "needs_action",
    lineKey: "studio.onboarding.models.status.installedNotSignedIn",
    values: {},
    evidenceLine: line(named, phrase("studio.onboarding.evidence.notSignedIn")),
    // Gemini CLI and Kimi sign in through the same route Settings › Installed
    // CLIs uses; ZCode is connected in its own app, which Settings explains.
    action: pathId === "zcode" ? "open_settings" : "sign_in",
  }
}

/**
 * The Rust hardware authority's verdict is a closed set of three tokens, and
 * they are Codevalanche's own vocabulary rather than the machine's — so they
 * are translated rather than quoted.
 */
const HARDWARE_VERDICT_KEYS: Readonly<Record<"runnable" | "unverified" | "insufficient", CodevalancheStudioLocaleKey>> = {
  runnable: "studio.onboarding.evidence.hardwareRunnable",
  unverified: "studio.onboarding.evidence.hardwareUnverified",
  insufficient: "studio.onboarding.evidence.hardwareInsufficient",
}

/**
 * The free local model's row when the starter cannot be offered here (lot C ·
 * C2), or null when it can. `not_admitted`: engine-control would refuse to
 * start it on this computer, so the row says so plainly and points at the
 * other ways. `unverified`: this computer could not be read, so nothing is
 * offered on a guess and the row asks to check again.
 */
function resolveCodevalancheOnboardingLocalStarterWithheld(
  localAi: CodevalancheOnboardingEvidence["localAi"],
): CodevalancheOnboardingModelPathStatus | null {
  if (isCodevalancheDesktopLocalAiLaunchOfferable(localAi.starterLaunch)) return null
  return localAi.starterLaunch === "unverified"
    ? {
      pathId: "local",
      state: "error",
      lineKey: "studio.onboarding.models.status.launchUnchecked",
      values: {},
      evidenceLine: null,
      action: "retry",
    }
    : {
      pathId: "local",
      state: "unavailable",
      lineKey: "studio.onboarding.models.status.cannotStartHere",
      values: {},
      evidenceLine: null,
      action: null,
    }
}

function resolveLocalPath(context: CodevalancheOnboardingModelPathContext): CodevalancheOnboardingModelPathStatus {
  const localAi = context.evidence.localAi
  if (localAi.state === "unread" || localAi.state === "reading") {
    return { pathId: "local", state: "checking", lineKey: "studio.onboarding.models.status.measuring", values: {}, evidenceLine: null, action: null }
  }
  if (localAi.state === "failed") {
    const error = localAiApplicationError(localAi.error)
    return {
      pathId: "local",
      state: "error",
      lineKey: error.messageKey,
      values: {},
      evidenceLine: line(quote(error.code)),
      action: "retry",
    }
  }
  const model = localAi.starterModelLabel ?? ""
  const size = formatCodevalancheOnboardingBytes(localAi.starterModelSizeBytes)
  const free = formatCodevalancheOnboardingBytes(localAi.freeDiskBytes)
  const evidenceLine = line(
    quote(model && size ? `${model} ${size}` : model),
    free
      ? phrase("studio.onboarding.evidence.freeSpace", { free })
      : phrase("studio.onboarding.evidence.freeSpaceUnmeasured"),
    localAi.hardwareVerdict ? phrase(HARDWARE_VERDICT_KEYS[localAi.hardwareVerdict]) : null,
  )

  if (localAi.installedModelCount > 0) {
    return {
      pathId: "local",
      state: "ready",
      lineKey: "studio.onboarding.models.status.localInstalled",
      values: {},
      evidenceLine: line(
        phrase("studio.onboarding.evidence.installedCount", { count: localAi.installedModelCount }),
        phrase(localAi.engineAvailable
          ? "studio.onboarding.evidence.engineAnswering"
          : "studio.onboarding.evidence.engineOnDemand"),
      ),
      action: null,
    }
  }
  if (localAi.downloadStatus && localAi.downloadStatus !== "failed") {
    return {
      pathId: "local",
      state: "needs_action",
      lineKey: "studio.onboarding.models.status.downloading",
      values: { percent: Math.round(localAi.downloadPercent ?? 0) },
      evidenceLine,
      action: null,
    }
  }
  // OFFER ONLY WHAT CAN START (lot C · C2). The starter starts only on a
  // computer its reviewed launch profile names; anywhere else the route says so
  // before the download, and the row offers nothing — no Download, no retry.
  const withheld = resolveCodevalancheOnboardingLocalStarterWithheld(localAi)
  if (withheld) return withheld
  if (localAi.downloadStatus === "failed") {
    return {
      pathId: "local",
      state: "needs_action",
      lineKey: "studio.onboarding.models.status.downloadFailed",
      values: {},
      evidenceLine,
      action: "download",
    }
  }
  if (localAi.hardwareVerdict === "insufficient") {
    return {
      pathId: "local",
      state: "unavailable",
      lineKey: "studio.onboarding.models.status.cannotRun",
      values: { reason: localAi.hardwareReason ?? "" },
      evidenceLine,
      action: null,
    }
  }
  if (!model) {
    return {
      pathId: "local",
      state: "unavailable",
      lineKey: "studio.onboarding.models.status.noStarterModel",
      values: {},
      evidenceLine,
      action: null,
    }
  }
  if (
    typeof localAi.starterModelSizeBytes === "number"
    && typeof localAi.freeDiskBytes === "number"
    && localAi.freeDiskBytes < localAi.starterModelSizeBytes
  ) {
    return {
      pathId: "local",
      state: "unavailable",
      lineKey: "studio.onboarding.models.status.notEnoughSpace",
      values: { size: size ?? "", free: free ?? "" },
      evidenceLine,
      action: null,
    }
  }
  return {
    pathId: "local",
    state: "needs_action",
    lineKey: free ? "studio.onboarding.models.status.fits" : "studio.onboarding.models.status.fitsUnmeasured",
    values: { model, size: size ?? "", free: free ?? "" },
    evidenceLine,
    action: "download",
  }
}

// ---------------------------------------------------------------------------
// The probe
// ---------------------------------------------------------------------------

type CodevalancheOnboardingVerificationState =
  /** No path chosen; nothing to probe. */
  | "no_choice"
  /** A path is chosen and the probe has not run yet. */
  | "not_run"
  | "running"
  /** The probe answered positively, just now. The only state with a tick. */
  | "verified"
  /** The probe answered, and the answer was no — or the probe itself failed. */
  | "failed"

export type CodevalancheOnboardingVerificationReading = {
  readonly pathId: CodevalancheOnboardingModelPathId | null
  readonly observedAt: string | null
  /** Body of `/api/codevalanche-desktop/claude/auth` after `{ action: "refresh" }`. */
  readonly claudeAuth?: unknown
  /** Body of `/api/codevalanche-desktop/codex/auth` after `{ action: "refresh" }`. */
  readonly codexAuth?: unknown
  /** Body of `/api/codevalanche-desktop/providers/status`. */
  readonly providerStatus?: unknown
  readonly apiKeyProviderId?: string
  /**
   * Whether the program that runs this provider's keys is on this computer,
   * as the walk's inventory read it. `false` refuses the tick whatever the
   * provider said about the key (R3 F3); absent means "not asked".
   */
  readonly apiKeyRunnerInstalled?: boolean
  /** Body of `/api/codevalanche-desktop/providers/inventory?fresh=1`, for a detected CLI. */
  readonly inventory?: unknown
  /** Body of `/api/codevalanche-desktop/local-ai`. */
  readonly localAi?: unknown
  /** Body of `/api/codevalanche-desktop/usage`. Optional; quota is a bonus line. */
  readonly usage?: unknown
  /** A transport failure. The probe never reached the route. */
  readonly transportError?: string | null
  /** The transport failure told in the reader's language (report #8); the raw text above is for code. */
  readonly transportCause?: string | null
}

export type CodevalancheOnboardingVerification = {
  readonly state: CodevalancheOnboardingVerificationState
  readonly headlineKey: CodevalancheStudioLocaleKey
  readonly values: Readonly<Record<string, string | number>>
  /** The probed fact behind the headline, quoted. */
  readonly evidenceLine: CodevalancheOnboardingEvidenceLine | null
  /** The provider's own usage window, when it reported one. */
  readonly quota: { readonly key: CodevalancheStudioLocaleKey; readonly values: Readonly<Record<string, string | number>> } | null
  readonly observedAt: string | null
  readonly retryable: boolean
}

export function createCodevalancheOnboardingVerification(
  state: "no_choice" | "not_run" | "running",
): CodevalancheOnboardingVerification {
  return {
    state,
    headlineKey: state === "no_choice"
      ? "studio.onboarding.verify.noChoice"
      : state === "running"
        ? "studio.onboarding.verify.running"
        : "studio.onboarding.verify.notRun",
    values: {},
    evidenceLine: null,
    quota: null,
    observedAt: null,
    retryable: state !== "running",
  }
}

export function resolveCodevalancheOnboardingVerification(
  reading: CodevalancheOnboardingVerificationReading,
): CodevalancheOnboardingVerification {
  if (!reading.pathId) return createCodevalancheOnboardingVerification("no_choice")
  if (reading.transportError) {
    if (reading.pathId === "local") {
      const error = localAiApplicationError(reading.transportError)
      return failed(error.messageKey, {}, error.code, reading.observedAt)
    }
    // Report #8: only the cause told in the reader's language reaches the sentence.
    return reading.transportCause
      ? failed("studio.onboarding.verify.failed.transport", { reason: reading.transportCause }, null, reading.observedAt)
      : failed("studio.onboarding.verify.failed.transportNoReason", {}, null, reading.observedAt)
  }
  switch (reading.pathId) {
    case "claude": return resolveClaudeVerification(reading)
    case "codex": return resolveCodexVerification(reading)
    case "api_key": return resolveApiKeyVerification(reading)
    case "local": return resolveLocalVerification(reading)
    case "gemini":
    case "kimi":
    case "zcode":
      return resolveDetectedCliVerification(reading.pathId, reading)
  }
}

const DETECTED_CLI_FALLBACK_LABELS: Readonly<Record<CodevalancheOnboardingDetectedModelPathId, string>> = {
  gemini: "Gemini CLI",
  kimi: "Kimi",
  zcode: "ZCode",
}

/**
 * A detected CLI verifies from a LIVE inventory read (`fresh=1`): the row must
 * be observed now, not served from the cache, and must pass the same rule the
 * start screen uses to say a first message can run.
 */
function resolveDetectedCliVerification(
  pathId: CodevalancheOnboardingDetectedModelPathId,
  reading: CodevalancheOnboardingVerificationReading,
): CodevalancheOnboardingVerification {
  const body = isRecord(reading.inventory) ? reading.inventory : null
  const inventory = body && isRecord(body.inventory) ? body.inventory : null
  if (!inventory || !Array.isArray(inventory.providers)) {
    return failed("studio.onboarding.verify.failed.noAnswer", {}, body ? readString(body.error) : null, reading.observedAt)
  }
  const cli = readCodevalancheOnboardingDetectedClis(inventory.providers).find((entry) => entry.cliId === pathId) ?? null
  const tool = cli?.label ?? DETECTED_CLI_FALLBACK_LABELS[pathId]
  if (!cli || !cli.installed) {
    return failed("studio.onboarding.verify.failed.notInstalled", { tool }, null, reading.observedAt)
  }
  const live = isRecord(inventory.freshness) && inventory.freshness.source === "observed"
  if (cli.ready && live) {
    return {
      state: "verified",
      headlineKey: "studio.onboarding.verify.ok.signedIn",
      values: { tool, account: "" },
      evidenceLine: line(quote(cli.version ? `${cli.label} ${cli.version}` : cli.label), phrase("studio.onboarding.evidence.signedIn")),
      quota: null,
      observedAt: reading.observedAt,
      retryable: true,
    }
  }
  return failed("studio.onboarding.verify.failed.notSignedIn", { tool }, null, reading.observedAt)
}

function resolveClaudeVerification(reading: CodevalancheOnboardingVerificationReading): CodevalancheOnboardingVerification {
  const body = isRecord(reading.claudeAuth) ? reading.claudeAuth : null
  if (!body) return failed("studio.onboarding.verify.failed.noAnswer", {}, null, reading.observedAt)
  if (body.installed !== true) {
    return failed("studio.onboarding.verify.failed.notInstalled", { tool: "Claude Code" }, null, reading.observedAt)
  }
  const version = readString(body.version)
  const account = readString(body.accountRef)
  const plan = readString(body.plan)
  if (body.signedIn === true && body.verificationState === "verified") {
    const evidenceLine = line(
      quote(`Claude Code${version ? ` ${version}` : ""}`),
      quote(account),
      plan ? phrase("studio.onboarding.evidence.plan", { plan }) : null,
    )
    return {
      state: "verified",
      headlineKey: account ? "studio.onboarding.verify.ok.signedInAs" : "studio.onboarding.verify.ok.signedIn",
      values: { tool: "Claude Code", account: account ?? "" },
      evidenceLine,
      quota: readQuota(reading.usage, "anthropic-cli"),
      observedAt: reading.observedAt,
      retryable: true,
    }
  }
  if (body.verificationState === "invalid") {
    return failed("studio.onboarding.verify.failed.rejected", { tool: "Claude Code" }, readString(body.message), reading.observedAt)
  }
  return failed(
    "studio.onboarding.verify.failed.notSignedIn",
    { tool: "Claude Code" },
    readString(body.message),
    reading.observedAt,
  )
}

function resolveCodexVerification(reading: CodevalancheOnboardingVerificationReading): CodevalancheOnboardingVerification {
  const body = isRecord(reading.codexAuth) ? reading.codexAuth : null
  const auth = body && isRecord(body.auth) ? body.auth : null
  if (!auth) return failed("studio.onboarding.verify.failed.noAnswer", {}, null, reading.observedAt)
  const status = readString(auth.status)
  const message = readString(auth.message)
  if (auth.cliAvailable === false || status === "unavailable") {
    return failed("studio.onboarding.verify.failed.notInstalled", { tool: "Codex" }, message, reading.observedAt)
  }
  if ((status === "connected" || status === "ready") && auth.authenticated !== false) {
    const authMode = readString(auth.authMode)
    return {
      state: "verified",
      headlineKey: "studio.onboarding.verify.ok.signedIn",
      values: { tool: "Codex", account: "" },
      // `status` and `authMode` are the auth route's own words, quoted as they came.
      evidenceLine: line(quote("Codex"), quote(status), quote(authMode)),
      quota: readQuota(reading.usage, "codex"),
      observedAt: reading.observedAt,
      retryable: true,
    }
  }
  if (status === "error") {
    return failed("studio.onboarding.verify.failed.transport", { reason: message ?? readString(auth.detail) ?? "" }, null, reading.observedAt)
  }
  return failed("studio.onboarding.verify.failed.notSignedIn", { tool: "Codex" }, message, reading.observedAt)
}

function resolveApiKeyVerification(reading: CodevalancheOnboardingVerificationReading): CodevalancheOnboardingVerification {
  const providerId = reading.apiKeyProviderId ?? CODEVALANCHE_ONBOARDING_DEFAULT_API_KEY_PROVIDER_ID
  const provider = describeCodevalancheOnboardingApiKeyProvider(providerId)
  const body = isRecord(reading.providerStatus) ? reading.providerStatus : null
  const providers = body && Array.isArray(body.providers) ? body.providers.filter(isRecord) : []
  const row = providers.find((entry) => entry.providerId === providerId) ?? null
  if (!row) return failed("studio.onboarding.verify.failed.noAnswer", {}, null, reading.observedAt)
  const status = readString(row.status)
  const message = readString(row.message)
  const modelCount = typeof row.modelCount === "number" ? row.modelCount : null
  // The provider can accept a key that nothing on this computer can run (R3
  // F3): Anthropic answers "ready" to a key Claude Code would need to use.
  const runner = resolveCodevalancheOnboardingApiKeyRunner(providerId)
  if (!runner) {
    return failed("studio.onboarding.models.status.keyNotForChat", { provider }, null, reading.observedAt)
  }
  if (status === "ready" && reading.apiKeyRunnerInstalled === false) {
    return failed("studio.onboarding.verify.failed.needsTool", { provider, tool: runner.label }, null, reading.observedAt)
  }
  if (status === "ready") {
    return {
      state: "verified",
      headlineKey: "studio.onboarding.verify.ok.apiKey",
      values: { provider },
      evidenceLine: line(
        quote(provider),
        phrase("studio.onboarding.evidence.ready"),
        modelCount !== null ? phrase("studio.onboarding.evidence.modelCount", { count: modelCount }) : null,
      ),
      quota: null,
      observedAt: reading.observedAt,
      retryable: true,
    }
  }
  if (status === "missing_secret") {
    return failed("studio.onboarding.verify.failed.noKey", { provider }, message, reading.observedAt)
  }
  if (status === "not_signed_in") {
    return failed("studio.onboarding.verify.failed.keyRejected", { provider }, message, reading.observedAt)
  }
  if (status === "disabled") {
    return failed("studio.onboarding.verify.failed.providerDisabled", { provider }, message, reading.observedAt)
  }
  return failed("studio.onboarding.verify.failed.providerDegraded", { provider }, message, reading.observedAt)
}

function resolveLocalVerification(reading: CodevalancheOnboardingVerificationReading): CodevalancheOnboardingVerification {
  const body = isRecord(reading.localAi) ? reading.localAi : null
  if (!body || body.ok === false) {
    const error = localAiApplicationError(body?.errorInfo ?? body?.error)
    return failed(error.messageKey, {}, error.code, reading.observedAt)
  }
  const status = isRecord(body.status) ? body.status : null
  const installed = Array.isArray(status?.installedModels) ? status.installedModels.filter(isRecord) : []
  if (installed.length > 0) {
    const first = installed[0]
    // The model's own label is a quotation; when the route named none, the
    // headline says "a local model" in the user's language rather than
    // interpolating an English phrase into a translated sentence.
    const label = readString(first?.label) ?? readString(first?.modelId)
    const engine = status?.available === true
    return {
      state: "verified",
      headlineKey: label
        ? (engine ? "studio.onboarding.verify.ok.localAnswering" : "studio.onboarding.verify.ok.localInstalled")
        : (engine ? "studio.onboarding.verify.ok.localAnsweringUnnamed" : "studio.onboarding.verify.ok.localInstalledUnnamed"),
      values: label ? { model: label } : {},
      evidenceLine: line(
        phrase("studio.onboarding.evidence.installedCount", { count: installed.length }),
        phrase(engine
          ? "studio.onboarding.evidence.engineAnswering"
          : "studio.onboarding.evidence.engineOnDemand"),
      ),
      quota: null,
      observedAt: reading.observedAt,
      retryable: true,
    }
  }
  const firstRun = isRecord(body.firstRun) ? body.firstRun : null
  const progress = firstRun && isRecord(firstRun.progress) ? firstRun.progress : null
  if (progress) {
    const percent = typeof progress.percent === "number" ? Math.round(progress.percent) : null
    return failed(
      "studio.onboarding.verify.failed.localDownloading",
      { percent: percent ?? 0 },
      readString(progress.status),
      reading.observedAt,
    )
  }
  return failed("studio.onboarding.verify.failed.localNotInstalled", {}, null, reading.observedAt)
}

/**
 * The provider's own rolling window, verbatim. `null` whenever the usage
 * route reported nothing for the row: an empty window list means "not
 * reported", never "unlimited".
 */
function readQuota(
  usage: unknown,
  providerId: string,
): CodevalancheOnboardingVerification["quota"] {
  const body = isRecord(usage) ? usage : null
  const providers = body && isRecord(body.providers) ? body.providers : null
  const row = providers && isRecord(providers[providerId]) ? providers[providerId] : null
  const windows = row && Array.isArray(row.rateLimitWindows) ? row.rateLimitWindows.filter(isRecord) : []
  const window = windows.find((entry) => typeof entry.usedPercent === "number") ?? null
  if (!window) return null
  const name = readString(window.windowName)
  const windowKey: CodevalancheStudioLocaleKey = name === "five_hour"
    ? "studio.onboarding.verify.window.fiveHour"
    : name === "seven_day"
      ? "studio.onboarding.verify.window.sevenDay"
      : "studio.onboarding.verify.window.generic"
  return {
    key: windowKey,
    values: {
      percent: Math.round(window.usedPercent as number),
      window: name ?? "",
      plan: readString(row?.planType) ?? readString(row?.plan) ?? "",
    },
  }
}

/**
 * `detail` is always the OTHER side's own words — a provider's message, a CLI's
 * error — so it is carried as a quote. Codevalanche does not invent a
 * translation for a sentence it did not write, and it does not add one of its
 * own beside it either.
 */
function failed(
  headlineKey: CodevalancheStudioLocaleKey,
  values: Readonly<Record<string, string | number>>,
  detail: string | null,
  observedAt: string | null,
): CodevalancheOnboardingVerification {
  return {
    state: "failed",
    headlineKey,
    values,
    evidenceLine: line(quote(detail)),
    quota: null,
    observedAt,
    retryable: true,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}
