import { formatCodevalancheBytes } from "../localization/codevalancheDisplayFormat.ts"
import {
  findCodevalancheDesktopLocalAiCatalogModel,
  type CodevalancheDesktopLocalAiCatalogModel,
} from "./codevalancheDesktopLocalAiCatalog.ts"
import {
  CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN,
  type CodevalancheDesktopLocalModelHardwareJudgement,
  type CodevalancheDesktopLocalModelHardwareVerdict,
} from "./codevalancheDesktopHardwareFingerprint.ts"
import type { CodevalancheDesktopLocalAiInstallJobStatus } from "./local-models/index.ts"
import {
  isCodevalancheDesktopLocalAiLaunchOfferable,
  type CodevalancheDesktopLocalAiLaunchQualification,
} from "./local-models/index.ts"

/**
 * The first-run path: one question, one answer, one button.
 *
 * The problem this file solves is not that Codevalanche lacks a way to reach a
 * running model - it is that reaching one required the user to already know
 * the answer. A stranger with no API key and no subscription landed on "What
 * do you want to build?", typed a prompt, watched a project get created, and
 * only THEN met "No model available" - a requirement stated after the work was
 * already done. Escaping it meant knowing that Settings has a Local AI
 * section, whether the admitted local model fits their PC, that
 * it must be downloaded, and that a role default then has to point at it.
 *
 * So this module answers, from state Codevalanche already holds, the only question
 * that matters on first run: CAN this user build something right now, and if
 * not, what is the single next thing they do about it?
 *
 * Three rules it inherits rather than reinvents:
 *
 *   1. The hardware answer is a receipt from `codevalanche-hardware-host`. This
 *      module projects it; it never implements the admission ladder.
 *   2. `unverified` never blocks. It is surfaced with its measured reason and
 *      the offer stands - refusing on "we could not tell" would invent an
 *      incapability, and promising on it would invent a capability.
 *   3. Every terminal state has a next step. There is no state that renders a
 *      spinner with nothing behind it, and no state whose only content is that
 *      something went wrong.
 */

/**
 * The model a user with nothing configured is offered.
 *
 * Qwen3.8 remains the curated first-run artifact and can be offered for chat
 * even while its agent qualification is absent. Smaller specialist models in
 * the catalog do not silently replace this product choice. The catalog's `agent`
 * projection decides whether the copy may also promise file edits; installing
 * an incompatible agent record never creates a write default.
 */
export const CODEVALANCHE_DESKTOP_FIRST_RUN_STARTER_MODEL_ID = "creator-local:qwen3.8:27b"

type CodevalancheDesktopFirstRunStepId =
  /** Something can run right now. Nothing is asked of the user. */
  | "ready"
  /** Nothing can run, but this PC can hold the starter model. One click. */
  | "install_local_model"
  /** A starter-model download is running, paused, or failed. */
  | "local_model_downloading"
  /** Local is genuinely out of reach here; a hosted provider is the only path. */
  | "connect_provider"

type CodevalancheDesktopFirstRunActionKind =
  | "install_local_model"
  | "resume_local_model"
  | "retry_local_model"
  | "open_local_ai_settings"
  | "open_provider_settings"

type CodevalancheDesktopFirstRunAction = {
  readonly kind: CodevalancheDesktopFirstRunActionKind
  readonly label: string
  /** Catalog model the action operates on, when it operates on one. */
  readonly modelId: string | null
}

export type CodevalancheDesktopFirstRunStep = {
  readonly id: CodevalancheDesktopFirstRunStepId
  /** True when the user can build right now. The UI renders nothing. */
  readonly satisfied: boolean
  readonly title: string
  /** What is true, in the user's terms. Never empty. */
  readonly body: string
  /**
   * The measured hardware sentence behind `body`, kept separate so a surface
   * can show the numbers without repeating them inside the copy. `null` only
   * when no hardware question was asked (`ready`).
   */
  readonly hardwareReason: string | null
  readonly hardwareVerdict: CodevalancheDesktopLocalModelHardwareVerdict | null
  readonly primaryAction: CodevalancheDesktopFirstRunAction | null
  readonly secondaryAction: CodevalancheDesktopFirstRunAction | null
  /** Download progress, when one is in flight or interrupted. */
  readonly progress: CodevalancheDesktopFirstRunProgress | null
  /**
   * Whether engine-control would START the starter on this computer, as far as
   * it can be known before the download (lot C · C2). Present whenever the
   * caller asked; the setup guide and Settings read it to withhold the offer.
   */
  readonly starterLaunch?: {
    readonly modelId: string
    readonly qualification: CodevalancheDesktopLocalAiLaunchQualification
  }
}

type CodevalancheDesktopFirstRunProgress = {
  readonly status: CodevalancheDesktopLocalAiInstallJobStatus
  readonly percent: number | null
  readonly completedLabel: string | null
  readonly totalLabel: string | null
  readonly etaLabel: string | null
}

/**
 * The install job as this decision needs it. Structural rather than the full
 * `CodevalancheDesktopLocalAiInstallJob` so a caller can pass the serialized client
 * record straight through.
 */
type CodevalancheDesktopFirstRunJob = {
  readonly modelId: string
  readonly status: CodevalancheDesktopLocalAiInstallJobStatus
  readonly percent: number | null
  readonly completedBytes: number | null
  readonly totalBytes: number | null
  readonly etaSeconds: number | null
  readonly resumable: boolean
  readonly error: string | null
}

export type CodevalancheDesktopFirstRunInput = {
  /**
   * Providers that are ready to serve a request RIGHT NOW - not merely
   * enabled, not merely listed. A provider that needs a key it does not have
   * belongs nowhere near this list, or the first-run card disappears for a
   * user who still cannot build.
   */
  readonly readyProviderIds: readonly string[]
  /** Engine-reported installed model tags, e.g. `qwen2.5:0.5b`. */
  readonly installedLocalModelTags: readonly string[]
  /** Install jobs Codevalanche currently knows about, in any status. */
  readonly jobs: readonly CodevalancheDesktopFirstRunJob[]
  /** Rust-owned admission receipt for the selected starter model. */
  readonly hardwareJudgement?: CodevalancheDesktopLocalModelHardwareJudgement
  /**
   * Whether engine-control would start the starter here
   * (`codevalancheDesktopLocalAiLaunchQualification.ts`). Absent means "not
   * asked", and the offer stands exactly as it did before the gate existed.
   */
  readonly launchQualification?: CodevalancheDesktopLocalAiLaunchQualification
  /** Overrides the starter model. Present for tests and future catalogs. */
  readonly starterModelId?: string
}

/**
 * The load-bearing decision. Pure, total, and four-valued: every input lands on
 * exactly one of `ready`, `install_local_model`, `local_model_downloading`,
 * `connect_provider`, and each of those carries a next step.
 *
 * Fail-closed reading of "can the user build": only an explicitly ready
 * provider or an actually-installed local model counts. Absence of evidence
 * resolves to "not ready" and shows the card, because the cost of showing an
 * unnecessary card is a glance, and the cost of hiding a necessary one is the
 * dead end this module exists to remove.
 */
export function resolveCodevalancheDesktopFirstRunStep(
  input: CodevalancheDesktopFirstRunInput,
): CodevalancheDesktopFirstRunStep {
  const step = resolveCodevalancheDesktopFirstRunStepBody(input)
  if (input.launchQualification === undefined) return step
  return {
    ...step,
    starterLaunch: {
      modelId: input.starterModelId ?? CODEVALANCHE_DESKTOP_FIRST_RUN_STARTER_MODEL_ID,
      qualification: input.launchQualification,
    },
  }
}

function resolveCodevalancheDesktopFirstRunStepBody(
  input: CodevalancheDesktopFirstRunInput,
): CodevalancheDesktopFirstRunStep {
  const starterModelId = input.starterModelId ?? CODEVALANCHE_DESKTOP_FIRST_RUN_STARTER_MODEL_ID
  const starter = findCodevalancheDesktopLocalAiCatalogModel(starterModelId)

  if (hasCodevalancheDesktopFirstRunCapability(input)) {
    return {
      id: "ready",
      satisfied: true,
      title: "Ready to build",
      body: "Codevalanche has a model it can run.",
      hardwareReason: null,
      hardwareVerdict: null,
      primaryAction: null,
      secondaryAction: null,
      progress: null,
    }
  }

  const job = findCodevalancheDesktopFirstRunStarterJob(input.jobs, starterModelId)
  // A download already under way keeps its card: it is running, and Settings ›
  // Local Models lists it with Cancel.
  if (job && (job.status === "queued" || job.status === "running")) {
    return buildCodevalancheDesktopFirstRunDownloadStep(job, starter)
  }
  // OFFER ONLY WHAT CAN START (lot C · C2). The starter is a model engine-control
  // starts only through a reviewed launch profile that names this computer; on
  // any other computer the download would land and the first Start would be
  // refused. No new download, no resume and no retry is offered there.
  if (!isCodevalancheDesktopLocalAiLaunchOfferable(input.launchQualification) && starter) {
    const hardware = input.hardwareJudgement ?? null
    const sizeLabel = downloadSizeLabel(starter.gguf?.sizeBytes ?? 0)
      ?? starter.approximateSizeLabel
    const unverified = input.launchQualification === "unverified"
    return {
      id: "connect_provider",
      satisfied: false,
      title: unverified
        ? "Codevalanche could not check this PC for its starter local model"
        : "Codevalanche's starter local model cannot start on this PC yet",
      body: unverified
        ? `Codevalanche could not read this PC's hardware, so it cannot tell whether ${starter.label} would start here, and it will not offer a ${sizeLabel} download on a guess. Check again, or add a provider API key or sign in to a provider in Settings.`
        : `${starter.label} starts only on computers it has been checked to start on, and this PC is not one of them yet, so Codevalanche will not offer a ${sizeLabel} download that could not run. To build here, add a provider API key or sign in to a provider in Settings.`,
      hardwareReason: hardware?.reason ?? null,
      hardwareVerdict: hardware?.verdict ?? null,
      primaryAction: { kind: "open_provider_settings", label: "Open provider settings", modelId: null },
      secondaryAction: null,
      progress: null,
    }
  }
  if (job) return buildCodevalancheDesktopFirstRunDownloadStep(job, starter)

  // No catalog entry means Codevalanche cannot name a size, so it cannot honestly
  // offer the download either. Fail closed onto the path that does not depend
  // on a number Codevalanche does not have.
  if (!starter) {
    return {
      id: "connect_provider",
      satisfied: false,
      title: "Connect a provider to start building",
      body: "Codevalanche has no local model it can offer on this version. Add an API key or sign in to a provider in Settings, then pick a model in the composer.",
      hardwareReason: null,
      hardwareVerdict: null,
      primaryAction: { kind: "open_provider_settings", label: "Open provider settings", modelId: null },
      secondaryAction: null,
      progress: null,
    }
  }

  const hardware = input.hardwareJudgement ?? missingCodevalancheDesktopHardwareJudgement(starter.label)
  const sizeLabel = downloadSizeLabel(starter.gguf?.sizeBytes ?? 0)
    ?? starter.approximateSizeLabel

  // `insufficient` is the ONLY verdict that withdraws the offer, and only
  // because it is the only one backed by measurements that all came back and
  // all came back short. `unverified` keeps the offer - see rule 2 above.
  if (hardware.verdict === "insufficient") {
    return {
      id: "connect_provider",
      satisfied: false,
      title: "This PC cannot run Codevalanche's starter local model",
      body: `${hardware.reason} Codevalanche will not start a ${sizeLabel} download it can already tell will not run. To build here, add a provider API key or sign in to a provider in Settings - a hosted model runs on the provider's hardware, not this PC.`,
      hardwareReason: hardware.reason,
      hardwareVerdict: hardware.verdict,
      primaryAction: { kind: "open_provider_settings", label: "Open provider settings", modelId: null },
      secondaryAction: {
        kind: "open_local_ai_settings",
        label: "See the full local model list",
        modelId: null,
      },
      progress: null,
    }
  }

  const offerBody = hardware.verdict === "unverified"
    ? `Codevalanche can install ${starter.label}, a ${sizeLabel} download that runs on this PC with no account and no API key. ${hardware.reason}`
    : `Codevalanche can install ${starter.label}, a ${sizeLabel} download that runs on this PC with no account and no API key. ${hardware.reason}`

  return {
    id: "install_local_model",
    satisfied: false,
    title: "Install a model to build with",
    body: `${offerBody} ${describeCodevalancheDesktopFirstRunStarterModel(starter)}`,
    hardwareReason: hardware.reason,
    hardwareVerdict: hardware.verdict,
    primaryAction: {
      kind: "install_local_model",
      label: `Install ${starter.label} (${sizeLabel})`,
      modelId: starter.modelId,
    },
    secondaryAction: {
      kind: "open_provider_settings",
      label: "Use an API key instead",
      modelId: null,
    },
    progress: null,
  }
}

/** Download sizes read like the publisher's (Hugging Face) figure: decimal units. */
function downloadSizeLabel(value: number): string | null {
  return Number.isFinite(value) && value > 0 ? formatCodevalancheBytes(value, { base: 1000, wholeFromTen: true }) : null
}

function missingCodevalancheDesktopHardwareJudgement(modelLabel: string): CodevalancheDesktopLocalModelHardwareJudgement {
  return {
    verdict: "unverified",
    reason:
      `Codevalanche's Rust hardware authority did not return an admission receipt for ${modelLabel}. `
      + "Unverified is not a refusal - you can still install it.",
    requiredBytes: CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN,
  }
}

/**
 * Says what the starter model IS and IS NOT, before the download rather than
 * after the first disappointing build. A model without an admitted `agent`
 * block is described as chat/planning only. For an admitted model, the copy
 * promises edits only from quality tier 2 upward.
 */
function describeCodevalancheDesktopFirstRunStarterModel(
  model: CodevalancheDesktopLocalAiCatalogModel,
): string {
  const capable = model.agent?.toolLoopReliable && model.agent.supportsCodeEdit
  return capable && model.agent!.qualityTier >= 2
    ? "It can hold a conversation and edit files in your project."
    : "It answers questions and plans work on this PC. Editing files needs a stronger model, which Codevalanche offers once this one proves the setup works."
}

/**
 * True when the user can get a model response right now. Deliberately narrow:
 * a listed-but-unready provider and a catalog-but-uninstalled model both count
 * as "cannot build".
 */
function hasCodevalancheDesktopFirstRunCapability(input: {
  readonly readyProviderIds: readonly string[]
  readonly installedLocalModelTags: readonly string[]
}): boolean {
  if (input.readyProviderIds.some((providerId) => providerId.trim().length > 0)) return true
  return input.installedLocalModelTags.some((tag) => tag.trim().length > 0)
}

/**
 * The job for the starter model, matched on either the qualified id or the raw
 * tag because the jobs store and the engine disagree on which one they record.
 * A job that already finished successfully is not a step - the installed-model
 * check above owns that case - and a finished-and-forgotten `canceled` job
 * must not out-rank a fresh offer, so only live and recoverable states match.
 */
function findCodevalancheDesktopFirstRunStarterJob(
  jobs: readonly CodevalancheDesktopFirstRunJob[],
  starterModelId: string,
): CodevalancheDesktopFirstRunJob | null {
  const tag = starterModelId.startsWith("creator-local:")
    ? starterModelId.slice("creator-local:".length)
    : starterModelId
  return jobs.find((job) => {
    if (job.modelId !== starterModelId && job.modelId !== tag) return false
    return job.status === "queued" || job.status === "running" ||
      job.status === "paused" || job.status === "failed"
  }) ?? null
}

function buildCodevalancheDesktopFirstRunDownloadStep(
  job: CodevalancheDesktopFirstRunJob,
  starter: CodevalancheDesktopLocalAiCatalogModel | null,
): CodevalancheDesktopFirstRunStep {
  const label = starter?.label ?? "the local model"
  const progress: CodevalancheDesktopFirstRunProgress = {
    status: job.status,
    percent: job.percent,
    completedLabel: downloadSizeLabel(job.completedBytes ?? 0),
    totalLabel: downloadSizeLabel(job.totalBytes ?? 0),
    etaLabel: formatCodevalancheDesktopFirstRunEta(job.etaSeconds),
  }
  const keptLabel = progress.completedLabel

  if (job.status === "failed") {
    // The error is quoted rather than summarised, and the kept bytes are named,
    // so "try again" is a claim the user can check rather than a hope.
    const resumeNote = job.resumable && keptLabel
      ? ` Codevalanche kept the ${keptLabel} it already downloaded and will continue from there.`
      : " Codevalanche will start the download again."
    return {
      id: "local_model_downloading",
      satisfied: false,
      title: `${label} did not finish downloading`,
      body: `${job.error?.trim() || "The download stopped before it completed."}${resumeNote}`,
      hardwareReason: null,
      hardwareVerdict: null,
      primaryAction: { kind: "retry_local_model", label: "Try again", modelId: job.modelId },
      secondaryAction: {
        kind: "open_provider_settings",
        label: "Use an API key instead",
        modelId: null,
      },
      progress,
    }
  }

  if (job.status === "paused") {
    const where = progress.completedLabel && progress.totalLabel
      ? ` It stopped at ${progress.completedLabel} of ${progress.totalLabel}.`
      : ""
    return {
      id: "local_model_downloading",
      satisfied: false,
      title: `${label} download is paused`,
      body: `Codevalanche is not downloading right now.${where} Resuming continues from where it stopped.`,
      hardwareReason: null,
      hardwareVerdict: null,
      primaryAction: { kind: "resume_local_model", label: "Resume download", modelId: job.modelId },
      secondaryAction: {
        kind: "open_provider_settings",
        label: "Use an API key instead",
        modelId: null,
      },
      progress,
    }
  }

  // Queued and running. Never a bare spinner: the card states the size, the
  // progress if the engine has reported any, and what happens when it lands.
  const measured = progress.completedLabel && progress.totalLabel
    ? `${progress.completedLabel} of ${progress.totalLabel} downloaded${progress.etaLabel ? `, about ${progress.etaLabel} left` : ""}.`
    : "Codevalanche is waiting for the download to report its first progress."
  return {
    id: "local_model_downloading",
    satisfied: false,
    title: `Downloading ${label}`,
    body: `${measured} You can leave this page - the download continues, and Codevalanche can build as soon as it finishes.`,
    hardwareReason: null,
    hardwareVerdict: null,
    primaryAction: null,
    secondaryAction: {
      kind: "open_local_ai_settings",
      label: "Manage the download",
      modelId: job.modelId,
    },
    progress,
  }
}

/** `null` in, `null` out - an absent ETA is never rendered as "0 seconds". */
function formatCodevalancheDesktopFirstRunEta(etaSeconds: number | null | undefined): string | null {
  if (typeof etaSeconds !== "number" || !Number.isFinite(etaSeconds) || etaSeconds <= 0) return null
  if (etaSeconds < 60) return `${Math.round(etaSeconds)} sec`
  const minutes = Math.round(etaSeconds / 60)
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  const remainder = minutes % 60
  return remainder === 0 ? `${hours} hr` : `${hours} hr ${remainder} min`
}
