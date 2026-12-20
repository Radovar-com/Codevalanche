import { formatCodevalancheBytes as formatSharedBytes } from "../localization/codevalancheDisplayFormat.ts"
const HARDWARE_UNKNOWN = "unknown" as const

/**
 * Thin TypeScript wire contract for the Rust hardware authority. It contains
 * the shapes, strict readers, and UI formatters for untrusted native-host
 * output; discovery, normalization, admission, and autotune live only in Rust.
 */

/**
 * The absent value. Never `0`, never `null` masquerading as a measurement.
 * `codevalanche_hardware_contract::HARDWARE_UNKNOWN` (generated).
 */
export const CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN = HARDWARE_UNKNOWN

export type CodevalancheDesktopHardwareUnknown = typeof CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN

/**
 * Which of the two stock Windows sources produced a VRAM number, in the trust
 * order this module applies. Recorded because "16 GB" and "16 GB, read from the
 * driver key because Windows' own WMI value is capped" are different claims,
 * and only the second one is auditable.
 */
type CodevalancheDesktopVramSource = "driver_registry" | "wmi_adapter_ram" | "unknown"

export type CodevalancheDesktopGpuFingerprint = {
  readonly name: string | CodevalancheDesktopHardwareUnknown
  readonly vramBytes: number | CodevalancheDesktopHardwareUnknown
  readonly driverVersion: string | CodevalancheDesktopHardwareUnknown
  /**
   * Additive diagnostics. Optional because the out-of-process Rust hardware
   * host emits the three fields above and nothing else; a document without
   * these is still a valid fingerprint, it just cannot explain itself.
   */
  readonly vramSource?: CodevalancheDesktopVramSource
  /**
   * Set only when `Win32_VideoController.AdapterRAM` came back at the UINT32
   * plateau for THIS adapter, i.e. Windows reported a placeholder instead of a
   * measurement. It is a fact about the SOURCE, not about the outcome: it stays
   * true when the driver registry then supplied the real number, because "WMI
   * lied here" is exactly what makes the registry read worth trusting.
   */
  readonly saturated32bit?: true
}

/**
 * `not_probed` is distinct from `probe_failed` on purpose: "we have not looked
 * yet" and "we looked and could not tell" are different truths, and collapsing
 * them would let an absent Rust receipt read as a measured negative.
 */
type CodevalancheDesktopGpuProbeResult =
  | { readonly status: "observed"; readonly gpus: readonly CodevalancheDesktopGpuFingerprint[] }
  | { readonly status: "not_probed" }
  | { readonly status: "unsupported_platform"; readonly platform: string }
  | { readonly status: "probe_failed"; readonly reason: string }

export type CodevalancheDesktopHardwareFingerprint = {
  readonly version: 1
  readonly totalRamBytes: number | CodevalancheDesktopHardwareUnknown
  readonly logicalCpuCount: number | CodevalancheDesktopHardwareUnknown
  readonly gpus: readonly CodevalancheDesktopGpuFingerprint[]
  /** Highest VRAM that was actually READ. `"unknown"` when nothing was read. */
  readonly maxVramBytes: number | CodevalancheDesktopHardwareUnknown
  /** True when at least one adapter's VRAM could not be read, or none was seen. */
  readonly hasUnreadableVram: boolean
  readonly gpuProbeStatus: CodevalancheDesktopGpuProbeResult["status"]
}

/**
 * Absence of a hardware receipt, represented without probing in TypeScript.
 * This is the only non-Rust product fallback: it grants no admission and makes
 * every hardware decision explicitly unverified.
 */
export const CODEVALANCHE_DESKTOP_HARDWARE_FINGERPRINT_UNKNOWN: CodevalancheDesktopHardwareFingerprint = Object.freeze({
  version: 1,
  totalRamBytes: CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN,
  logicalCpuCount: CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN,
  gpus: [],
  maxVramBytes: CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN,
  hasUnreadableVram: true,
  gpuProbeStatus: "not_probed",
})

/**
 * The verdict a hardware fingerprint gives about one local model.
 *
 * `unverified` is the fail-closed-but-honest middle: we did not observe enough
 * to promise the model runs, and we did not observe enough to refuse it
 * either. It is surfaced with its reason so the user can act on it.
 */
export type CodevalancheDesktopLocalModelHardwareVerdict = "runnable" | "unverified" | "insufficient"

export type CodevalancheDesktopLocalModelHardwareJudgement = {
  readonly verdict: CodevalancheDesktopLocalModelHardwareVerdict
  readonly reason: string
  readonly requiredBytes: number | CodevalancheDesktopHardwareUnknown
}

type CodevalancheDesktopLocalModelAutotuneOutcome = "planned" | "refused"

type CodevalancheDesktopLocalModelAutotuneReasonCode =
  | "plan_derived"
  | "model_size_unknown"
  | "context_ceiling_unknown"
  | "ram_unknown"
  | "hardware_unverified"
  | "hardware_insufficient"
  | "memory_budget_insufficient"
  | "arithmetic_overflow"

type CodevalancheDesktopLocalModelAutotuneRationaleCode =
  | "memory_budget_from_measured_ram"
  | "vram_budget_from_measured_vram"
  | "vram_unknown_cpu_only"
  | "gpu_layer_count_unknown_cpu_only"
  | "full_gpu_offload_fits"
  | "full_gpu_offload_does_not_fit"
  | "partial_gpu_offload_fits"
  | "context_selected_from_bounded_ladder"
  | "batch_selected_from_bounded_ladder"
  // Added 2026-09-05 with the header-priced context estimate. THE DOOR BELOW
  // REFUSES A CODE IT DOES NOT KNOW, so a receipt carrying one of these against
  // an unextended reader is read as nonconforming and the whole autotune table
  // comes back empty. Adding a rationale code in Rust means adding it here in
  // the same change.
  | "context_cost_from_model_header"
  | "context_cost_flat_reserve_header_silent"
  | "sliding_window_cache_capped"
  | "moe_expert_weights_fully_resident"
  | "context_at_model_ceiling"
  | "context_limited_by_uncapped_safety_bound"
  | "gpu_placement_includes_kv_cache"

/**
 * Why the planned window is not larger, so the picker can state a reason beside
 * the number instead of a bare "8K".
 *
 *   model_ceiling               everything the weights were trained for
 *   memory_budget               a larger rung did not fit measured memory
 *   uncapped_safety_bound       it fit the header-priced estimate but not the
 *                               bound that assumes llama.cpp does NOT cap a
 *                               sliding-window layer's cache
 *   header_silent_flat_reserve  the model's header carried no KV figures, so
 *                               the conservative flat reserve chose the window
 */
export type CodevalancheDesktopLocalModelContextLimit =
  | "model_ceiling"
  | "memory_budget"
  | "uncapped_safety_bound"
  | "header_silent_flat_reserve"

type CodevalancheDesktopLocalModelTuningPlan = {
  readonly contextSize: number
  readonly batchSize: number
  readonly gpuLayers: number
  readonly memoryBudgetBytes: number
}

export type CodevalancheDesktopLocalModelAutotuneReceipt = {
  readonly receiptVersion: 1
  readonly outcome: CodevalancheDesktopLocalModelAutotuneOutcome
  readonly reasonCode: CodevalancheDesktopLocalModelAutotuneReasonCode
  readonly admissionReasonCode: string | null
  readonly fingerprintVersion: 1
  readonly modelLabel: string
  readonly modelSizeBytes: number | null
  readonly contextCeiling: number | null
  readonly gpuLayerCount: number | null
  readonly measuredRamBytes: number | null
  readonly measuredVramBytes: number | null
  readonly memoryBudgetBytes: number | null
  readonly vramBudgetBytes: number | null
  readonly estimatedPeakBytes: number | null
  /** F16 cache bytes one more context token costs, from the header. */
  readonly kvBytesPerToken: number | null
  /** Cache bytes that do not grow with the window (sliding-window layers). */
  readonly kvConstantBytes: number | null
  /** Experts resident, and how many run per token. Reported, never subtracted. */
  readonly expertCount: number | null
  readonly expertsUsedPerToken: number | null
  /** Why the planned window is not larger. Null on a refusal. */
  readonly contextLimitedBy: CodevalancheDesktopLocalModelContextLimit | null
  readonly plan: CodevalancheDesktopLocalModelTuningPlan | null
  readonly rationaleCodes: readonly CodevalancheDesktopLocalModelAutotuneRationaleCode[]
}

export function formatCodevalancheDesktopFingerprintBytes(
  value: number | CodevalancheDesktopHardwareUnknown,
): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null
  return formatSharedBytes(value)
}

export function formatCodevalancheDesktopFingerprintText(
  value: string | CodevalancheDesktopHardwareUnknown,
): string | null {
  return value === CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN ? null : value
}

/** The adapter Codevalanche would offload to: the one with the most READ VRAM. */
export function selectCodevalancheDesktopPrimaryGpu(
  fingerprint: CodevalancheDesktopHardwareFingerprint,
): CodevalancheDesktopGpuFingerprint | null {
  if (fingerprint.gpus.length === 0) return null
  let best: CodevalancheDesktopGpuFingerprint | null = null
  for (const gpu of fingerprint.gpus) {
    if (typeof gpu.vramBytes !== "number") continue
    if (!best || typeof best.vramBytes !== "number" || gpu.vramBytes > best.vramBytes) best = gpu
  }
  return best ?? fingerprint.gpus[0] ?? null
}

// ---------------------------------------------------------------------------
// Wire-door readers.
//
// A second implementation of this contract exists out of process (the Rust
// hardware host under desktop/native/rust/hardware-admission), and its answers
// arrive as UNTRUSTED JSON over stdio. These readers are the door such a
// document must pass to become a fingerprint or judgement this module's types
// stand behind. The readers enforce the measured-or-`"unknown"` vocabulary,
// derived fingerprint consistency, and fail-closed verdict invariants. Null
// means NO; a document these readers refuse is a document no caller may act
// on. The Rust satellite conformance suite resolves
// them BY NAME through tests/helpers/rustSatelliteRegistry.mts, so the
// satellite is graded by the shipped contract rather than by test-local
// shapes.
//
// Wire notes, both deliberate:
//   - Unknown EXTRA fields are ignored, matching the established reader idiom
//     (`readEngineHostIdentity` and friends read named fields and ignore the
//     rest); the Rust side is allowed to carry additive diagnostics such as
//     `gpuUnreadableReason`.
//   - Extras that ARE declared get validated when present: a diagnostic field
//     with an unusable value is worse than an absent one.
// ---------------------------------------------------------------------------

const CODEVALANCHE_DESKTOP_GPU_PROBE_STATUSES = [
  "observed",
  "not_probed",
  "unsupported_platform",
  "probe_failed",
] as const satisfies readonly CodevalancheDesktopGpuProbeResult["status"][]

const CODEVALANCHE_DESKTOP_VRAM_SOURCES = [
  "driver_registry",
  "wmi_adapter_ram",
  "unknown",
] as const satisfies readonly CodevalancheDesktopVramSource[]

const CODEVALANCHE_DESKTOP_HARDWARE_VERDICTS = [
  "runnable",
  "unverified",
  "insufficient",
] as const satisfies readonly CodevalancheDesktopLocalModelHardwareVerdict[]

const CODEVALANCHE_DESKTOP_AUTOTUNE_REASON_CODES = [
  "plan_derived",
  "model_size_unknown",
  "context_ceiling_unknown",
  "ram_unknown",
  "hardware_unverified",
  "hardware_insufficient",
  "memory_budget_insufficient",
  "arithmetic_overflow",
] as const satisfies readonly CodevalancheDesktopLocalModelAutotuneReasonCode[]

const CODEVALANCHE_DESKTOP_AUTOTUNE_RATIONALE_CODES = [
  "memory_budget_from_measured_ram",
  "vram_budget_from_measured_vram",
  "vram_unknown_cpu_only",
  "gpu_layer_count_unknown_cpu_only",
  "full_gpu_offload_fits",
  "full_gpu_offload_does_not_fit",
  "partial_gpu_offload_fits",
  "context_selected_from_bounded_ladder",
  "batch_selected_from_bounded_ladder",
  "context_cost_from_model_header",
  "context_cost_flat_reserve_header_silent",
  "sliding_window_cache_capped",
  "moe_expert_weights_fully_resident",
  "context_at_model_ceiling",
  "context_limited_by_uncapped_safety_bound",
  "gpu_placement_includes_kv_cache",
] as const satisfies readonly CodevalancheDesktopLocalModelAutotuneRationaleCode[]

const CODEVALANCHE_DESKTOP_AUTOTUNE_CONTEXT_LIMITS = [
  "model_ceiling",
  "memory_budget",
  "uncapped_safety_bound",
  "header_silent_flat_reserve",
] as const satisfies readonly CodevalancheDesktopLocalModelContextLimit[]

function toPositiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null
}

/** A wire value that must be a positive safe integer or the literal `"unknown"`. */
function readMeasuredWireNumber(value: unknown): number | CodevalancheDesktopHardwareUnknown | null {
  if (value === CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN) return CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN
  return toPositiveInteger(value)
}

/** A wire value that must be non-blank text or the literal `"unknown"`. */
function readObservedWireText(value: unknown): string | CodevalancheDesktopHardwareUnknown | null {
  if (typeof value !== "string" || value.trim() === "") return null
  return value
}

function readWireRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/**
 * Reads an untrusted hardware-fingerprint document. Beyond field shapes, the
 * two DERIVED fields are re-derived and compared, exactly as the Rust
 * authority computes them: `maxVramBytes` must be the largest VRAM actually read (or
 * `"unknown"` when none was), and `hasUnreadableVram` must say whether any
 * adapter's VRAM is unread or no adapter was seen. A fingerprint whose summary
 * disagrees with its own adapter list is refused — that inconsistency is how a
 * saturated or invented capability would smuggle itself past the ladder.
 */
export function readCodevalancheDesktopHardwareFingerprintDocument(
  value: unknown,
): CodevalancheDesktopHardwareFingerprint | null {
  const record = readWireRecord(value)
  if (!record) return null
  if (record.version !== 1) return null

  const totalRamBytes = readMeasuredWireNumber(record.totalRamBytes)
  if (totalRamBytes === null) return null
  const logicalCpuCount = readMeasuredWireNumber(record.logicalCpuCount)
  if (logicalCpuCount === null) return null

  if (!Array.isArray(record.gpus)) return null
  const gpus: CodevalancheDesktopGpuFingerprint[] = []
  for (const entry of record.gpus) {
    const gpu = readWireRecord(entry)
    if (!gpu) return null
    const name = readObservedWireText(gpu.name)
    const vramBytes = readMeasuredWireNumber(gpu.vramBytes)
    const driverVersion = readObservedWireText(gpu.driverVersion)
    if (name === null || vramBytes === null || driverVersion === null) return null

    // Additive diagnostics: absent is fine, present must be usable AND must
    // agree with the reading it describes. A document naming a source for a
    // number it does not have - or withholding one for a number it does - is
    // exactly the inconsistency a fabricated capability would hide behind.
    let vramSource: CodevalancheDesktopVramSource | undefined
    if (gpu.vramSource !== undefined) {
      if (!(CODEVALANCHE_DESKTOP_VRAM_SOURCES as readonly unknown[]).includes(gpu.vramSource)) return null
      vramSource = gpu.vramSource as CodevalancheDesktopVramSource
      const claimsMeasurement = vramSource !== "unknown"
      if (claimsMeasurement !== (typeof vramBytes === "number")) return null
    }
    // `false` is not accepted: the flag is present-and-true or absent, so it
    // can never assert a negative nobody checked.
    let saturated32bit: true | undefined
    if (gpu.saturated32bit !== undefined) {
      if (gpu.saturated32bit !== true) return null
      saturated32bit = true
    }

    gpus.push({
      name,
      vramBytes,
      driverVersion,
      ...(vramSource ? { vramSource } : {}),
      ...(saturated32bit ? { saturated32bit } : {}),
    })
  }

  const gpuProbeStatus = record.gpuProbeStatus
  if (!(CODEVALANCHE_DESKTOP_GPU_PROBE_STATUSES as readonly unknown[]).includes(gpuProbeStatus)) return null
  // The builder takes adapters only from an `observed` probe; any other status
  // has, by construction, nothing to list.
  if (gpuProbeStatus !== "observed" && gpus.length > 0) return null

  const readVram = gpus
    .map((gpu) => gpu.vramBytes)
    .filter((vram): vram is number => typeof vram === "number")
  const expectedMaxVram = readVram.length > 0 ? Math.max(...readVram) : CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN
  if (record.maxVramBytes !== expectedMaxVram) return null

  const expectedHasUnreadable = gpus.length === 0 ||
    gpus.some((gpu) => gpu.vramBytes === CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN)
  if (record.hasUnreadableVram !== expectedHasUnreadable) return null

  // Additive diagnostic: validated when present. An observed probe has, by
  // definition, no unreadable-probe reason to report.
  if (record.gpuUnreadableReason !== undefined) {
    if (typeof record.gpuUnreadableReason !== "string" || record.gpuUnreadableReason.trim() === "") return null
    if (gpuProbeStatus === "observed") return null
  }

  return {
    version: 1,
    totalRamBytes,
    logicalCpuCount,
    gpus,
    maxVramBytes: expectedMaxVram,
    hasUnreadableVram: expectedHasUnreadable,
    gpuProbeStatus: gpuProbeStatus as CodevalancheDesktopGpuProbeResult["status"],
  }
}

/**
 * Reads an untrusted model-hardware judgement document. The one cross-field
 * law is the judge's own: unknown required bytes can only ever answer
 * `unverified` — a `runnable` or `insufficient` verdict resting on a number
 * nobody has is a fabricated capability claim, in either direction.
 */
function readCodevalancheDesktopLocalModelHardwareJudgementDocument(
  value: unknown,
): CodevalancheDesktopLocalModelHardwareJudgement | null {
  const record = readWireRecord(value)
  if (!record) return null
  const verdict = record.verdict
  if (!(CODEVALANCHE_DESKTOP_HARDWARE_VERDICTS as readonly unknown[]).includes(verdict)) return null
  if (typeof record.reason !== "string" || record.reason.trim() === "") return null
  const requiredBytes = readMeasuredWireNumber(record.requiredBytes)
  if (requiredBytes === null) return null
  if (requiredBytes === CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN && verdict !== "unverified") return null
  // Additive diagnostic: which signals went unread. Validated when present.
  if (record.unreadSignals !== undefined) {
    if (!Array.isArray(record.unreadSignals)) return null
    if (record.unreadSignals.some((signal) => typeof signal !== "string" || signal.trim() === "")) return null
  }
  return {
    verdict: verdict as CodevalancheDesktopLocalModelHardwareVerdict,
    reason: record.reason,
    requiredBytes,
  }
}

/**
 * The door for one `discovery` answer from an out-of-process hardware host:
 * the whole wire frame, fingerprint validated by
 * {@link readCodevalancheDesktopHardwareFingerprintDocument}, and the elapsed
 * measurement required to be a real positive count — discovery that reports
 * zero or negative time is reporting work that did not happen.
 */
export function readCodevalancheDesktopHardwareDiscovery(value: unknown): {
  readonly fingerprint: CodevalancheDesktopHardwareFingerprint
  readonly elapsedMicros: number
} | null {
  const record = readWireRecord(value)
  if (!record) return null
  if (record.type !== "discovery") return null
  const fingerprint = readCodevalancheDesktopHardwareFingerprintDocument(record.fingerprint)
  if (!fingerprint) return null
  const elapsedMicros = toPositiveInteger(record.elapsedMicros)
  if (elapsedMicros === null) return null
  return { fingerprint, elapsedMicros }
}

/**
 * The door for one `admission` answer from an out-of-process hardware host.
 * `fingerprintSource` must name a thing that actually happened — the verdict
 * was reached against the fingerprint this host discovered, or against the one
 * the client supplied; a verdict whose basis is unnameable is unauditable.
 */
export function readCodevalancheDesktopHardwareAdmission(value: unknown): {
  readonly judgement: CodevalancheDesktopLocalModelHardwareJudgement
  readonly fingerprintSource: "discovered" | "supplied"
} | null {
  const record = readWireRecord(value)
  if (!record) return null
  if (record.type !== "admission") return null
  const fingerprintSource = record.fingerprintSource
  if (fingerprintSource !== "discovered" && fingerprintSource !== "supplied") return null
  const judgement = readCodevalancheDesktopLocalModelHardwareJudgementDocument(record.judgement)
  if (!judgement) return null
  return { judgement, fingerprintSource }
}

function readOptionalPositiveWireNumber(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return null
  const parsed = toPositiveInteger(value)
  return parsed === null ? undefined : parsed
}

/** Strict door for the Rust autotuner's machine-readable receipt. */
function readCodevalancheDesktopLocalModelAutotuneReceipt(
  value: unknown,
): CodevalancheDesktopLocalModelAutotuneReceipt | null {
  const record = readWireRecord(value)
  if (!record || record.receiptVersion !== 1 || record.fingerprintVersion !== 1) return null
  const outcome = record.outcome
  if (outcome !== "planned" && outcome !== "refused") return null
  const reasonCode = record.reasonCode
  if (!(CODEVALANCHE_DESKTOP_AUTOTUNE_REASON_CODES as readonly unknown[]).includes(reasonCode)) return null
  if (typeof record.modelLabel !== "string" || !record.modelLabel.trim()) return null

  const modelSizeBytes = readOptionalPositiveWireNumber(record.modelSizeBytes)
  const contextCeiling = readOptionalPositiveWireNumber(record.contextCeiling)
  const gpuLayerCount = readOptionalPositiveWireNumber(record.gpuLayerCount)
  const measuredRamBytes = readOptionalPositiveWireNumber(record.measuredRamBytes)
  const measuredVramBytes = readOptionalPositiveWireNumber(record.measuredVramBytes)
  const memoryBudgetBytes = readOptionalPositiveWireNumber(record.memoryBudgetBytes)
  const vramBudgetBytes = readOptionalPositiveWireNumber(record.vramBudgetBytes)
  const estimatedPeakBytes = readOptionalPositiveWireNumber(record.estimatedPeakBytes)
  if (
    modelSizeBytes === undefined
    || contextCeiling === undefined
    || gpuLayerCount === undefined
    || measuredRamBytes === undefined
    || measuredVramBytes === undefined
    || memoryBudgetBytes === undefined
    || vramBudgetBytes === undefined
    || estimatedPeakBytes === undefined
  ) return null

  if (!Array.isArray(record.rationaleCodes)) return null
  if (record.rationaleCodes.some(
    (code) => !(CODEVALANCHE_DESKTOP_AUTOTUNE_RATIONALE_CODES as readonly unknown[]).includes(code),
  )) return null
  const rationaleCodes = record.rationaleCodes as CodevalancheDesktopLocalModelAutotuneRationaleCode[]
  const admissionReasonCode = record.admissionReasonCode === undefined || record.admissionReasonCode === null
    ? null
    : typeof record.admissionReasonCode === "string" && record.admissionReasonCode.trim()
      ? record.admissionReasonCode
      : undefined
  if (admissionReasonCode === undefined) return null

  let plan: CodevalancheDesktopLocalModelTuningPlan | null = null
  if (record.plan !== null && record.plan !== undefined) {
    const document = readWireRecord(record.plan)
    if (!document) return null
    const planContext = toPositiveInteger(document.contextSize)
    const planBatch = toPositiveInteger(document.batchSize)
    const planBudget = toPositiveInteger(document.memoryBudgetBytes)
    const planGpuLayers = typeof document.gpuLayers === "number" && Number.isSafeInteger(document.gpuLayers)
      && document.gpuLayers >= 0 ? document.gpuLayers : null
    if (planContext === null || planBatch === null || planBudget === null || planGpuLayers === null) return null
    plan = {
      contextSize: planContext,
      batchSize: planBatch,
      gpuLayers: planGpuLayers,
      memoryBudgetBytes: planBudget,
    }
  }

  // The header-derived figures, added 2026-09-05. Every one is optional on the
  // wire because every one is a reading: a model whose header carried nothing
  // publishes none of them, and the flat reserve's rationale code says so.
  const kvBytesPerToken = readOptionalPositiveWireNumber(record.kvBytesPerToken)
  const kvConstantBytes = readOptionalPositiveWireNumber(record.kvConstantBytes)
  const expertCount = readOptionalPositiveWireNumber(record.expertCount)
  const expertsUsedPerToken = readOptionalPositiveWireNumber(record.expertsUsedPerToken)
  if (
    kvBytesPerToken === undefined
    || kvConstantBytes === undefined
    || expertCount === undefined
    || expertsUsedPerToken === undefined
  ) return null
  const contextLimitedBy = record.contextLimitedBy === undefined || record.contextLimitedBy === null
    ? null
    : (CODEVALANCHE_DESKTOP_AUTOTUNE_CONTEXT_LIMITS as readonly unknown[]).includes(record.contextLimitedBy)
      ? record.contextLimitedBy as CodevalancheDesktopLocalModelContextLimit
      : undefined
  if (contextLimitedBy === undefined) return null

  if (outcome === "planned") {
    if (reasonCode !== "plan_derived" || !plan || memoryBudgetBytes === null || estimatedPeakBytes === null) return null
    if (plan.memoryBudgetBytes !== memoryBudgetBytes || estimatedPeakBytes > memoryBudgetBytes) return null
    if (contextCeiling === null || plan.contextSize > contextCeiling) return null
    if (gpuLayerCount === null ? plan.gpuLayers !== 0 : plan.gpuLayers > gpuLayerCount) return null
  } else if (plan !== null || reasonCode === "plan_derived") {
    return null
  }

  return {
    receiptVersion: 1,
    outcome,
    reasonCode: reasonCode as CodevalancheDesktopLocalModelAutotuneReasonCode,
    admissionReasonCode,
    fingerprintVersion: 1,
    modelLabel: record.modelLabel,
    modelSizeBytes,
    contextCeiling,
    gpuLayerCount,
    measuredRamBytes,
    measuredVramBytes,
    memoryBudgetBytes,
    vramBudgetBytes,
    estimatedPeakBytes,
    kvBytesPerToken,
    kvConstantBytes,
    expertCount,
    expertsUsedPerToken,
    contextLimitedBy,
    plan,
    rationaleCodes,
  }
}

/** Door for one complete `autotune` host answer. */
export function readCodevalancheDesktopHardwareAutotune(value: unknown): {
  readonly receipt: CodevalancheDesktopLocalModelAutotuneReceipt
  readonly fingerprintSource: "discovered" | "supplied"
} | null {
  const record = readWireRecord(value)
  if (!record || record.type !== "autotune") return null
  const fingerprintSource = record.fingerprintSource
  if (fingerprintSource !== "discovered" && fingerprintSource !== "supplied") return null
  const receipt = readCodevalancheDesktopLocalModelAutotuneReceipt(record.receipt)
  return receipt ? { receipt, fingerprintSource } : null
}
