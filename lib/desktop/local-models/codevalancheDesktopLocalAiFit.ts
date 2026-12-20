import type { CodevalancheDesktopHardwareFingerprint } from "../codevalancheDesktopHardwareFingerprint.ts"

/**
 * Per-quant hardware fit estimation (LM Studio parity, 20260829).
 *
 * The four verdicts mirror LM Studio's `willFitEstimation` vocabulary exactly,
 * because that vocabulary is what users of the reference experience already
 * know how to read:
 *
 *   - `fullGPUOffload`   — weights and cache likely fit the observed GPU budget;
 *   - `partialGPUOffload` — some layers fit in VRAM, the rest spill to RAM;
 *   - `fitWithoutGPU`    — no usable GPU reading, but the model likely fits
 *                          in system RAM (CPU inference);
 *   - `willNotFit`       — the combined memory this machine OBSERVED cannot
 *                          hold the model; downloading is not recommended.
 *
 * `unknown` is this codebase's own honest fifth state: the fingerprint could
 * not observe enough of the machine to answer. Advice, never a gate — the
 * verdict INFORMS the quant chooser and badge, it never blocks a download
 * (same law as `codevalancheDesktopLocalAiCompatibility.ts`: missing facts are
 * unavailable, not incompatibility).
 *
 * The estimate is deliberately conservative and static: weights at rest plus a
 * KV-cache/compute overhead floor. Real fit is decided at load by the engine
 * (`--estimate-only` class checks are the Rust hardware authority's job);
 * these numbers only have to be honest enough that a 16GB-VRAM machine sees
 * "Full GPU Offload Possible" on a 5GB quant and "Likely too large" on a
 * 60GB one — the decision LM Studio's badge supports.
 */
export type CodevalancheDesktopLocalAiFitVerdict =
  | "fullGPUOffload"
  | "partialGPUOffload"
  | "fitWithoutGPU"
  | "willNotFit"
  | "unknown"

/**
 * The GGUF header facts the Rust registry parses from the model's own bytes and
 * publishes on `/v1/models`. Every field is nullable because a header can be
 * read partially, and a missing fact must produce "unknown", never a guess.
 */
type CodevalancheDesktopLocalAiModelHeaderFacts = {
  /** `<arch>.block_count` — transformer layers. */
  readonly blockCount: number | null
  /** `<arch>.attention.head_count_kv`, falling back to head_count for MHA models. */
  readonly kvHeadCount: number | null
  /** embedding_length / head_count. */
  readonly headDim: number | null
  /** `<arch>.context_length` — the MODEL's maximum, not this PC's. */
  readonly contextLength: number | null
}

export type CodevalancheDesktopLocalAiKvCacheType = "f16" | "q8_0" | "q4_0"

type CodevalancheDesktopLocalAiFitFingerprint = Pick<
  CodevalancheDesktopHardwareFingerprint,
  "totalRamBytes" | "maxVramBytes" | "gpuProbeStatus" | "hasUnreadableVram"
> & {
  /**
   * Memory actually free right now, when the hardware authority measured it.
   * LAI-03: judging a 16 GB model against TOTAL memory said `fullGPUOffload` on
   * a machine whose available RAM then fell to 14,929,920 B under load.
   */
  readonly availableRamBytes?: number | null
  readonly availableVramBytes?: number | null
}

export type CodevalancheDesktopLocalAiFitInput = {
  readonly sizeBytes: number
  readonly fingerprint: CodevalancheDesktopLocalAiFitFingerprint
  /** GGUF header facts; absent keeps a lower bound, never a positive fit claim. */
  readonly header?: CodevalancheDesktopLocalAiModelHeaderFacts
  /** The context the load will ACTUALLY use — the load plan's, not the catalog's. */
  readonly contextTokens?: number | null
  /** F16 unless the plan says otherwise; matches the control-plane template. */
  readonly kvCacheType?: CodevalancheDesktopLocalAiKvCacheType
}

const GIB = 1024 ** 3

/**
 * Bytes per KV element. llama.cpp's quantized caches carry a small per-block
 * scale: b10453 stores 34 bytes per 32 Q8_0 elements and 18 per 32 Q4_0
 * elements. Include it before comparing an allocation with available memory.
 */
const KV_BYTES_PER_ELEMENT: Record<CodevalancheDesktopLocalAiKvCacheType, number> = {
  f16: 2,
  q8_0: 34 / 32,
  q4_0: 18 / 32,
}

function positiveInteger(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null
}

function observedAvailableBytes(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * KV cache size for a context, from the model's own header.
 *
 * `2 * layers * kv_heads * head_dim * context * bytes_per_element` — the K and V
 * tensors llama.cpp allocates up front for the whole context. This is the term
 * the old estimate was missing entirely, and it is the term that dominates: for
 * Qwen3.8 27B it is ~1 GiB at 8K and ~34 GiB at 262K, against a fixed 1.6 GiB
 * "overhead" the UI used at every context.
 *
 * Returns `null` when any fact is missing — a KV estimate built on a guessed
 * layer count would be worse than no estimate.
 */
export function estimateCodevalancheDesktopLocalAiKvCacheBytes(input: {
  readonly blockCount: number | null
  readonly kvHeadCount: number | null
  readonly headDim: number | null
  readonly contextTokens: number | null
  readonly kvCacheType?: CodevalancheDesktopLocalAiKvCacheType
}): number | null {
  const blockCount = positiveInteger(input.blockCount)
  const kvHeadCount = positiveInteger(input.kvHeadCount)
  const headDim = positiveInteger(input.headDim)
  const contextTokens = positiveInteger(input.contextTokens)
  if (blockCount === null || kvHeadCount === null || headDim === null || contextTokens === null) {
    return null
  }
  const cacheType = input.kvCacheType ?? "f16"
  if (cacheType !== "f16" && headDim % 32 !== 0) return null
  const bytesPerElement = KV_BYTES_PER_ELEMENT[cacheType]
  // llama-context.cpp pads n_ctx to 256 before allocating the cache.
  const allocatedTokens = Math.ceil(contextTokens / 256) * 256
  const bytes = 2 * blockCount * kvHeadCount * headDim * allocatedTokens * bytesPerElement
  return Number.isSafeInteger(bytes) ? bytes : null
}

/**
 * Overhead floor for context + compute buffers at the default launch context.
 * 10% of the weights, floored at 1.25 GiB — the same order of magnitude
 * llama.cpp allocates for an 8K context on the catalog's mid-size models.
 */
export function estimateCodevalancheLocalAiRuntimeOverheadBytes(sizeBytes: number): number {
  return Math.max(Math.ceil(sizeBytes * 0.1), Math.round(1.25 * GIB))
}

/** RAM is never spent to the last byte: the OS and the app keep their share. */
const RAM_USABLE_FRACTION = 0.75
/** A GPU below this dedicated-VRAM floor is not worth a partial offload story. */
const MIN_USEFUL_VRAM_BYTES = 2 * GIB
/** Keep the native standard VRAM reserve when publishing a static fit badge. */
const VRAM_USABLE_FRACTION = 0.9

export type CodevalancheDesktopLocalAiFitEstimate = {
  readonly verdict: CodevalancheDesktopLocalAiFitVerdict
  readonly weightsBytes: number
  /** `null` when the header facts or the context were not known. */
  readonly kvCacheBytes: number | null
  /** Compute/graph buffers: the historical floor, still an estimate. */
  readonly overheadBytes: number
  readonly requiredBytes: number
  /** The context this estimate is FOR. `null` means "no context was supplied". */
  readonly contextTokens: number | null
  /**
   * Whether the verdict was judged against memory that is free right now, or
   * against installed totals because availability was not measured. The UI must
   * be able to say which, so a `willNotFit` on a busy machine is not read as a
   * permanent verdict about the hardware.
   */
  readonly memoryBasis: "available" | "total"
}

/**
 * The full fit calculation, including the KV cache at the context that will
 * actually be used — LAI-03.
 *
 * Two changes over the original estimate, both of which the audit proved
 * necessary on real hardware:
 *
 *  1. context is priced. The old estimate charged a fixed
 *     `max(10% of weights, 1.25 GiB)` whether the model loaded at 8K or 262K.
 *  2. memory is compared against what is FREE when the machine measured it.
 *     Total memory said `fullGPUOffload` for a model whose load then drove
 *     available RAM to 14,929,920 B.
 *
 * Without a complete header and a named context, the historical overhead
 * remains a lower bound. It can rule out a model, but cannot certify a load.
 */
export function estimateCodevalancheDesktopLocalAiFitDetailed(
  input: CodevalancheDesktopLocalAiFitInput,
): CodevalancheDesktopLocalAiFitEstimate {
  const sizeBytes = input.sizeBytes
  const contextTokens = positiveInteger(input.contextTokens)
  const kvCacheBytes = input.header
    ? estimateCodevalancheDesktopLocalAiKvCacheBytes({
        blockCount: input.header.blockCount,
        kvHeadCount: input.header.kvHeadCount,
        headDim: input.header.headDim,
        contextTokens,
        ...(input.kvCacheType ? { kvCacheType: input.kvCacheType } : {}),
      })
    : null

  const { fingerprint } = input
  const availableRam = observedAvailableBytes(fingerprint.availableRamBytes)
  const availableVram = observedAvailableBytes(fingerprint.availableVramBytes)
  const memoryBasis: "available" | "total" =
    availableRam !== null || availableVram !== null ? "available" : "total"

  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return {
      verdict: "unknown",
      weightsBytes: 0,
      kvCacheBytes,
      overheadBytes: 0,
      requiredBytes: 0,
      contextTokens,
      memoryBasis,
    }
  }

  // Price cache tensors separately from the compute/graph reserve.
  const overheadBytes = estimateCodevalancheLocalAiRuntimeOverheadBytes(sizeBytes)
  const requiredBytes = sizeBytes + overheadBytes + (kvCacheBytes ?? 0)

  const totalRam = positiveInteger(
    typeof fingerprint.totalRamBytes === "number" ? fingerprint.totalRamBytes : null,
  )
  // Keep the native planner's 3/4 headroom policy for measured free RAM too;
  // availability can change between the badge and the actual launch.
  const ramBudget =
    availableRam !== null ? Math.floor(Math.min(availableRam, totalRam ?? availableRam) * RAM_USABLE_FRACTION) : totalRam === null ? null : totalRam * RAM_USABLE_FRACTION

  const vramObserved =
    fingerprint.gpuProbeStatus === "observed" &&
    !fingerprint.hasUnreadableVram &&
    typeof fingerprint.maxVramBytes === "number" &&
    Number.isSafeInteger(fingerprint.maxVramBytes) &&
    fingerprint.maxVramBytes >= MIN_USEFUL_VRAM_BYTES
  // A measured availability of ~0 is a real answer ("the GPU is busy"), so the
  // MIN_USEFUL_VRAM_BYTES floor applies to the card, not to what is free on it.
  const vramBudget = vramObserved
    ? Math.floor((availableVram !== null
      ? Math.min(availableVram, fingerprint.maxVramBytes as number)
      : (fingerprint.maxVramBytes as number)) * VRAM_USABLE_FRACTION)
    : null

  const verdict = ((): CodevalancheDesktopLocalAiFitVerdict => {
    // An invalid requested context cannot describe an allocation.
    if (input.contextTokens != null && contextTokens === null) return "unknown"
    // GPU offload still allocates host-side graph/runtime buffers.
    if (ramBudget !== null && ramBudget < overheadBytes) return "willNotFit"
    if (vramBudget !== null && vramBudget > 0) {
      if (requiredBytes <= vramBudget) {
        return ramBudget === null || requiredBytes > ramBudget ? "unknown" : "fullGPUOffload"
      }
      if (ramBudget === null) return "unknown"
      if (requiredBytes <= ramBudget) return "partialGPUOffload"
      // The scalar fingerprint does not distinguish UMA from dedicated VRAM.
      // Only the native device ledger can spend both pools independently.
      if (requiredBytes <= vramBudget + ramBudget) return "unknown"
      return "willNotFit"
    }
    if (ramBudget === null) return "unknown"
    if (requiredBytes <= ramBudget) return "fitWithoutGPU"
    return "willNotFit"
  })()

  return {
    verdict: kvCacheBytes === null && verdict !== "willNotFit" ? "unknown" : verdict,
    weightsBytes: sizeBytes,
    kvCacheBytes,
    overheadBytes,
    requiredBytes,
    contextTokens,
    memoryBasis,
  }
}

export function estimateCodevalancheDesktopLocalAiFit(
  input: CodevalancheDesktopLocalAiFitInput,
): CodevalancheDesktopLocalAiFitVerdict {
  return estimateCodevalancheDesktopLocalAiFitDetailed(input).verdict
}

type CodevalancheDesktopLocalAiContextSource =
  | "load_plan"
  | "requested"
  | "model_maximum"
  | "unknown"

export type CodevalancheDesktopLocalAiContextCoherence = {
  /** What the MODEL supports, from its GGUF header / catalog record. */
  readonly modelMaximumContextTokens: number | null
  /** What this PC will actually load — never larger than the maximum. */
  readonly effectiveContextTokens: number | null
  readonly source: CodevalancheDesktopLocalAiContextSource
  /** False when the user asked for one context and gets another. */
  readonly agreesWithRequest: boolean
}

/**
 * Reconciles the three context numbers the product used to show as one — LAI-05.
 *
 * The catalog advertised Qwen at 262K, the settings control accepted up to
 * 1,048,576, and the engine loaded 8,192 for every model. A single "context"
 * field cannot carry that, so callers get both numbers and the reason they
 * differ.
 *
 * Only an engine load plan establishes this PC's window. A request and a model
 * maximum are separate facts; absent planning evidence stays unknown.
 */
export function resolveCodevalancheDesktopLocalAiContextCoherence(input: {
  readonly modelMaximumContextTokens: number | null
  readonly requestedContextTokens: number | null
  readonly loadPlanContextTokens: number | null
}): CodevalancheDesktopLocalAiContextCoherence {
  const maximum = positiveInteger(input.modelMaximumContextTokens)
  const requested = positiveInteger(input.requestedContextTokens)
  const planned = positiveInteger(input.loadPlanContextTokens)

  if (planned !== null) {
    return {
      modelMaximumContextTokens: maximum,
      effectiveContextTokens: planned,
      source: "load_plan",
      agreesWithRequest: requested === null || requested === planned,
    }
  }
  return {
    modelMaximumContextTokens: maximum,
    effectiveContextTokens: null,
    source: "unknown",
    agreesWithRequest: requested === null,
  }
}

/**
 * The quant a download sheet preselects (LM Studio's thumbs-up badge).
 *
 * Preference order mirrors the reference experience:
 *   1. only quants this machine can actually hold (full > partial > CPU-fit);
 *   2. among those, the ~4-bit K-quant sweet spot when present (Q4_K_M first),
 *      because it is the best quality-per-byte default for chat;
 *   3. otherwise the LARGEST quant that still fits — more bits, better output.
 * With no KV/context information, Q4_K_M (or the middle option) remains the
 * default preference. That preference is not a hardware fit certificate.
 */
export function pickCodevalancheDesktopLocalAiRecommendedQuant<
  T extends { readonly quant: string; readonly sizeBytes: number },
>(
  options: readonly T[],
  fingerprint: CodevalancheDesktopLocalAiFitInput["fingerprint"],
): T | null {
  if (options.length === 0) return null
  const ranked = options.map((option) => ({
    option,
    verdict: estimateCodevalancheDesktopLocalAiFit({ sizeBytes: option.sizeBytes, fingerprint }),
  }))
  const tierOrder: readonly CodevalancheDesktopLocalAiFitVerdict[] = [
    "fullGPUOffload",
    "partialGPUOffload",
    "fitWithoutGPU",
  ]
  for (const tier of tierOrder) {
    const inTier = ranked.filter((entry) => entry.verdict === tier)
    if (inTier.length === 0) continue
    const sweetSpot = inTier.find((entry) => /^q4_k_m$/i.test(entry.option.quant))
      ?? inTier.find((entry) => /^q4_k/i.test(entry.option.quant))
    if (sweetSpot) return sweetSpot.option
    return inTier.reduce((largest, entry) =>
      entry.option.sizeBytes > largest.option.sizeBytes ? entry : largest,
    ).option
  }
  const fallback = options.find((option) => /^q4_k_m$/i.test(option.quant))
  return fallback ?? options[Math.floor((options.length - 1) / 2)] ?? null
}
