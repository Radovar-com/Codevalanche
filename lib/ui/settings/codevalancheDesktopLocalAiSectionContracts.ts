import type { LocalActionReply } from "../../generated/contracts/local-action-view.ts"
import type {
  CodevalancheDesktopLocalAiRuntimeAction,
  CodevalancheDesktopLocalAiStatus,
  LocalExecutionReceipt,
} from "@/lib/desktop/local-models/index.ts"
import type {
  CodevalancheDesktopLocalAiRole,
} from "@/lib/desktop/codevalancheDesktopSettings"
import type {
  CodevalancheDesktopLocalAiInstalledLaunch,
  CodevalancheDesktopLocalAiLaunchQualification,
} from "@/lib/desktop/local-models/index.ts"
import type {
  CodevalancheDesktopLocalAiRuntimePane,
  CodevalancheDesktopLocalAiRuntimeSettingsClient,
} from "@/app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane"
import type {
  CodevalancheDesktopLocalAiBrowseHardwareVerdict,
  CodevalancheDesktopLocalAiBrowseIndexEntry,
} from "@/app/studio/settings/_components/codevalancheDesktopLocalAiSectionHelpers"
import type {
  CodevalancheSettingsTranslationKey,
} from "@/lib/localization/codevalancheSettingsLocaleKeys"
import type { CodevalancheLocalAiModelRuntimeSettingsEntry } from "@/lib/desktop/local-models/index.ts"
import type { ApplicationErrorInfo } from "../../errors/applicationError.ts"


/**
 * Same field anatomy as the profile inputs in the General section — two
 * settings surfaces, one vocabulary.
 */
type LocalReply = LocalActionReply<CodevalancheDesktopLocalAiRole>
export type CodevalancheDesktopLocalAiClientResponse = {
  readonly errorInfo?: ApplicationErrorInfo
  readonly modelRuntimeSettings?: readonly CodevalancheLocalAiModelRuntimeSettingsEntry[]
  /** Absent: the answer carried no readable acknowledgement, which is neither a yes nor a refusal. */
  readonly ok?: LocalReply["ok"]
  readonly status?: CodevalancheDesktopLocalAiStatus
  readonly jobs?: readonly CodevalancheDesktopLocalAiInstallJobClient[]
  readonly job?: CodevalancheDesktopLocalAiInstallJobClient
  readonly availability?: readonly CodevalancheDesktopLocalAiAvailabilityClient[]
  /**
   * The remote source sweep behind `availability` has not settled yet, and the
   * server answered without waiting for it. The field above is then either
   * absent or the previous launch's answer, and one follow-up read collects the
   * real one. Older servers omit this, which reads as "nothing is pending".
   */
  readonly availabilityPending?: boolean
  readonly runtime?: CodevalancheDesktopLocalAiRuntimeClient
  readonly compatibility?: readonly CodevalancheDesktopLocalAiCompatibilityClient[]
  /**
   * OPTIONAL per-model durable-artifact facts (update availability, partial
   * download bytes). Older servers omit the field entirely; every consumer
   * treats "absent" as "no update, no partial download".
   */
  readonly localArtifacts?: readonly CodevalancheDesktopLocalAiLocalArtifactClient[]
  /**
   * Model folders on disk that the catalog no longer claims — what a retired
   * catalog entry leaves behind. Absent on older servers, which is rendered as
   * "nothing to reclaim" rather than as an error.
   */
  readonly orphanedModelDirectories?: readonly CodevalancheDesktopLocalAiOrphanedModelDirectoryClient[]
  /**
   * RC-1 — whether this PC can actually INFER, published independently of the
   * control plane's HTTP liveness. Absent on older servers, which renders as
   * "no prerequisite known" and leaves the previous behaviour untouched.
   */
  readonly inferenceRuntime?: CodevalancheDesktopLocalAiInferenceRuntimeClient
  /** F-06 — exact all-files bytes measured on disk. Absent on older servers. */
  readonly storeUsage?: CodevalancheDesktopLocalAiStoreUsageClient
  /** LAI-02 — previous-generation stores the resolver cannot see. */
  readonly legacyStores?: readonly CodevalancheDesktopLocalAiLegacyStoreClient[]
  /**
   * L2-G round 2: the old-store duplicate check is still running, so
   * `legacyStores` is absent and one follow-up read collects it.
   */
  readonly legacyStoresPending?: boolean
  /** LAI-05 — model maximum vs effective context per model. */
  readonly modelContexts?: readonly CodevalancheDesktopLocalAiModelContextClient[]
  /**
   * Per-model hardware readiness the GET already computes server-side. Only
   * `agentModels` is read here (the Browse "Recommended for this PC" badge);
   * absent on older servers, which renders as "no recommendation" — never as
   * an error and never as a gate.
   */
  readonly hardware?: CodevalancheDesktopLocalAiHardwareClient
  /** F7: the verified Browse index, server-loaded; absent on older servers. */
  readonly modelIndex?: CodevalancheDesktopLocalAiModelIndexClient | null
  /** F4: registry installations — the imports, from the registry itself. */
  readonly importedInstallations?: readonly CodevalancheDesktopLocalAiImportedInstallationClient[]
  /** Discovery installs (LM Studio parity): the durable browse register. */
  readonly browseInstalls?: readonly CodevalancheDesktopLocalAiBrowseInstallClient[]
  /** Runtime knobs (idle TTL, default context, guardrails). */
  readonly runtimeSettings?: CodevalancheDesktopLocalAiRuntimeSettingsClient
  /**
   * Lot C · C2: the first-run step's answer to "would the engine start the
   * starter model on this computer". Only `starterLaunch` is read here.
   */
  readonly firstRun?: {
    readonly starterLaunch?: {
      readonly modelId: string
      readonly qualification: CodevalancheDesktopLocalAiLaunchQualification
    }
  } | null
  /**
   * Lot C · C2: per installed model, would the engine start it here. Only the
   * GET carries it (it needs this computer's fingerprint id), so an answer is
   * kept until the next GET replaces it.
   */
  readonly installedLaunch?: readonly CodevalancheDesktopLocalAiInstalledLaunch[]
  readonly action?: LocalReply["action"]
  readonly error?: string | null
}

/**
 * Mirrors the engine's runtime snapshot. Declared here rather than imported so
 * this client component stays off server-only modules.
 */
export type CodevalancheDesktopLocalAiRuntimeTelemetryClient = {
  readonly lastPromptTokPerSec?: number | null
  readonly lastGenTokPerSec?: number | null
  readonly lastPromptTokens?: number | null
  readonly lastCachedTokens?: number | null
  readonly kvCacheHitPercent?: number | null
  readonly prefixStabilizerRestores?: number
  readonly compactedToolOutputs?: number
  readonly speedProfile?: "turbo" | "balanced" | "deep"
  readonly gpuProfile?: string | null
  readonly vramDedicatedBytes?: number | null
  readonly vramSharedBytes?: number | null
  readonly autoTuned?: boolean
}

export type CodevalancheDesktopLocalAiRuntimeClient = {
  readonly executionReceipt?: LocalExecutionReceipt | null
  readonly status:
    | "installed_stopped"
    | "starting"
    | "ready"
    | "busy"
    | "stopping"
    | "error"
    | "recovery_required"
  readonly tag: string | null
  readonly modelLoaded: boolean
  readonly modelReady: boolean
  readonly activeRequests: number
  readonly generation: number
  readonly startedAt: string | null
  readonly readyAt: string | null
  readonly error: { readonly code: string; readonly message: string } | null
  readonly recoveryReason: string | null
  readonly diagnostics: Record<string, unknown> | null
  readonly engineReachable: boolean
  readonly planInputsCurrent?: boolean
  readonly contextWindowTokens?: number | null
  readonly kvCacheType?: string | null
  readonly telemetry?: CodevalancheDesktopLocalAiRuntimeTelemetryClient | null
}

export type CodevalancheDesktopLocalAiCompatibilityClient = {
  readonly modelId: string
  readonly verdict: "runnable" | "blocked" | "unknown"
  readonly blockedReason: string | null
  readonly facts: readonly {
    readonly id: string
    readonly label: string
    readonly value: string | null
    readonly kind: "observed" | "estimate"
  }[]
  /**
   * Fingerprint-v1 sizing answer for THIS PC — separate from `verdict`
   * (worker5, 20260903). The server has always computed and sent these two
   * fields (`buildCodevalancheDesktopLocalAiCompatibility`); this mirror was
   * simply missing them, which is why the row could only ever show the
   * catalog's static per-model text ("64GB RAM recommended") instead of the
   * real, machine-specific admission judgement.
   */
  readonly hardwareVerdict?: "runnable" | "unverified" | "insufficient"
  readonly hardwareReason?: string
}

/**
 * The client slice of the GET payload's `hardware` profile: per-model
 * readiness verdicts. Declared here (like the runtime mirror above) so this
 * client component stays off server-only modules.
 */
export type CodevalancheDesktopLocalAiHardwareClient = {
  readonly gpuProbeStatus?: string | null
  readonly totalRamBytes?: number | null
  readonly totalVramBytes?: number | null
  readonly availableRamBytes?: number | null
  readonly availableVramBytes?: number | null
  readonly relaxedBudgetBytes?: number | null
  readonly agentModels?: readonly {
    readonly modelId: string
    readonly verdict: CodevalancheDesktopLocalAiBrowseHardwareVerdict | "recommended" | "compatible" | "too_large"
    /** Native load policy for all required files. Older hosts sent only the hardware estimate. */
    readonly withinLoadBudget?: boolean
    readonly reason?: string
  }[]
  /** Machine facts for the Runtime pane; absent on older servers. */
  readonly totalRamGb?: number
  readonly logicalCpuCount?: number
  readonly gpuName?: string | null
  readonly gpuVramLabel?: string | null
  readonly gpuDriverVersion?: string | null
  readonly gpuVramUnderReportedByWindows?: boolean
}

/**
 * The OPTIONAL signed model index, passed by the desktop settings page when it
 * has one. `null` (the default) is a legitimate answer — Browse then renders
 * every row exactly as it rendered before the index existed, because the
 * index is presentation-only, never an allowlist.
 */
export type CodevalancheDesktopLocalAiModelIndexClient = {
  readonly entries: readonly CodevalancheDesktopLocalAiBrowseIndexEntry[]
}

export type CodevalancheDesktopLocalAiImportedInstallationClient = {
  readonly tag: string
  readonly modelId: string
  readonly label: string
  readonly sizeBytes: number
  readonly architecture: string | null
  readonly importedAt: string
  readonly source: string
}

export type CodevalancheDesktopLocalAiBrowseInstallClient = {
  readonly modelId: string
  readonly tag: string
  readonly label: string
  readonly repoId: string
  readonly quant: string
  readonly sizeBytes: number
  readonly architecture: string | null
  readonly contextLength: number | null
  readonly licenseId: string | null
  readonly registeredAt: string
  /** Observable capability chips captured at install; absent on older servers. */
  readonly capabilities?: readonly ("vision" | "tools" | "reasoning" | "embedding")[]
}

export type CodevalancheDesktopLocalAiLocalArtifactClient = {
  readonly modelId: string
  readonly updateAvailable: boolean | null
  readonly partialBytes: number | null
}

/**
 * A downloaded model folder with no catalog entry to name it.
 *
 * There is no `modelId` on purpose: losing the catalog entry is exactly what
 * makes one of these, so the folder name on disk is the only identity left —
 * and it is what the reclaim action is keyed to.
 */
export type CodevalancheDesktopLocalAiOrphanedModelDirectoryClient = {
  readonly directoryName: string
  readonly path: string
  readonly sizeBytes: number
}

export type CodevalancheDesktopLocalAiInstallJobClient = {
  readonly id: string
  readonly action: "pull" | "update"
  readonly modelId: string
  readonly modelTag: string
  readonly label: string
  readonly status: "queued" | "running" | "paused" | "succeeded" | "failed" | "canceled"
  readonly percent: number | null
  readonly completedBytes: number | null
  readonly totalBytes: number | null
  readonly speedBytesPerSec?: number | null
  readonly etaSeconds?: number | null
  readonly resumable?: boolean
  readonly message: string
  readonly messageKey?: CodevalancheSettingsTranslationKey
  readonly error: string | null
  readonly startedAt: string
  readonly updatedAt: string
  readonly finishedAt: string | null
}

export type CodevalancheDesktopLocalAiAvailabilityClient = {
  readonly modelId: string
  readonly available: boolean
  readonly sizeBytes: number
  readonly resumable: boolean
  readonly reason: string | null
  readonly checkedAt: string
}

/** F-06 — exact store accounting, as the GET measures it from disk. */
export type CodevalancheDesktopLocalAiStoreUsageClient = {
  readonly root: string
  readonly exists: boolean
  readonly totalBytes: number
  readonly installedArtifactBytes: number
  readonly importedBlobBytes: number
  readonly stagingBytes: number
  readonly orphanBytes: number
  readonly metadataBytes: number
}

/** LAI-02 — a previous-generation store found beside the current one. */
export type CodevalancheDesktopLocalAiLegacyStoreClient = {
  readonly directoryName: string
  readonly root: string
  readonly usage: CodevalancheDesktopLocalAiStoreUsageClient
  /** LAI-02 preview: what could be freed here without losing anything. */
  readonly reclaimable?: readonly {
    readonly kind: "duplicate" | "partial"
    readonly relativePath: string
    readonly sizeBytes: number
  }[]
  readonly reclaimableBytes?: number
}

/** LAI-05 — model maximum vs effective context, per model, as the GET publishes it. */
export type CodevalancheDesktopLocalAiModelContextClient = {
  readonly modelId: string
  readonly modelMaximumContextTokens: number | null
  readonly effectiveContextTokens: number | null
  readonly source: "load_plan" | "requested" | "model_maximum" | "unknown"
}

/** RC-1 — the inference-runtime prerequisite, as the GET publishes it. */
export type CodevalancheDesktopLocalAiInferenceRuntimeClient = {
  readonly engineVersion?: string | null
  readonly status: "ready" | "missing" | "unsupported"
  readonly packId: string | null
  readonly installable: boolean
  readonly reason: string | null
  readonly installProgress?: {
    readonly phase: "downloading" | "verifying" | "extracting"
    readonly completedBytes: number
    readonly totalBytes: number
    readonly percent: number
  } | null
}

export type CodevalancheDesktopLocalAiClientAction =
  | CodevalancheDesktopLocalAiRuntimeAction
  | "pause"
  | "resume"
  | "retry"
  | "cancel"
  | "start_model"
  | "stop_model"
  | "recover_runtime"
  | "restart_engine"
  | "refresh_inference_runtime"

export type CodevalancheDesktopLocalAiClientActionResult = {
  readonly errorInfo?: ApplicationErrorInfo
  readonly ok: boolean
  readonly message?: string
  readonly error?: string
}

/**
 * Structural shims for the Runtime pane's read-only props: the pane needs a
 * few fields of the status/hardware payloads and declares its own narrow
 * types; the section's richer runtime types satisfy them structurally.
 */
export type CodevalancheDesktopLocalAiRuntimePaneStatusShim = Parameters<typeof CodevalancheDesktopLocalAiRuntimePane>[0]["status"]
export type CodevalancheDesktopLocalAiRuntimePaneHardwareShim = Parameters<typeof CodevalancheDesktopLocalAiRuntimePane>[0]["hardware"]
