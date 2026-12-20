import { getEnvironment } from '../config/environment.ts'
/**
 * The product's client for the Rust hardware-admission satellite
 * (`desktop/native/rust/hardware-admission`, binary `codevalanche-hardware-host`).
 *
 * WHY THIS EXISTS: the satellite began as a rung-for-rung port of the retired
 * TypeScript hardware judge with BYTE-IDENTICAL reason strings, proven by
 * `tests/codevalanche-rust-hardware-admission-conformance.test.mts` against the real
 * binary. This client is how the product reaches it. The Rust satellite is the
 * SOLE hardware-admission authority: the TypeScript judge and the
 * admission-authority selection seam that once chose between them are gone
 * (seam retired 2026-08-18 — it accepted only `rust` or refused, so it
 * selected nothing; its env name lives on only in the census registry).
 *
 * EVERY ANSWER GOES THROUGH THE SHIPPED WIRE DOORS. The host's frames are
 * UNTRUSTED JSON over stdio, and this module does not grow a second reader for
 * them: `readCodevalancheDesktopHardwareDiscovery` and
 * `readCodevalancheDesktopHardwareAdmission` — the exact readers the conformance
 * suite grades the satellite with — are the only path from a frame to a value
 * this module returns. A frame those doors refuse is answered as a typed
 * `nonconforming` outcome, never acted on.
 *
 * NO SILENT FALLBACK. If the binary is absent, this fails with a typed error
 * listing every path it searched. There is NO TypeScript implementation left to
 * answer from, and none may be reinvented: a fallback nobody sees is how "we
 * measured the Rust path" becomes false without anybody lying. The owner's
 * standing rule about provider fallback is the same rule.
 */

import { createCodevalancheNativeStdioLineFramer } from "./codevalancheNativeStdioTransport.ts"
import { spawnCodevalancheBackgroundProcess } from "./platform/codevalancheBackgroundProcess.ts"
import { existsSync } from "node:fs"
import path from "node:path"
import { codevalancheDesktopPlatform } from "./codevalancheDesktopPlatform.ts"

import {
  readCodevalancheDesktopHardwareAdmission,
  readCodevalancheDesktopHardwareAutotune,
  readCodevalancheDesktopHardwareDiscovery,
  readCodevalancheDesktopHardwareFingerprintDocument,
  type CodevalancheDesktopHardwareFingerprint,
  type CodevalancheDesktopLocalModelHardwareJudgement,
  type CodevalancheDesktopLocalModelAutotuneReceipt,
} from "./codevalancheDesktopHardwareFingerprint.ts"
import type { CodevalancheDesktopLocalAiCatalogModelKvHeader } from "./codevalancheDesktopLocalAiCatalogKvHeaderContract.ts"
import { createSafeCodevalancheDesktopOsEnv } from "./codevalancheDesktopSafeExecutionEnv.ts"

// The Rust hardware host is retired; these are the versions its last build spoke,
// kept only so this Node-era client still type-checks until it goes with the Node line.
const HARDWARE_CONTRACT_VERSION = 4 as const
const HARDWARE_FINGERPRINT_RECEIPT_VERSION = 1 as const
const HARDWARE_RESOURCE_LOAD_PLAN_RECEIPT_VERSION = 2 as const

/** The stdio contract version this client speaks (`HARDWARE_CONTRACT_VERSION`, generated). A mismatch is a typed fatal on the host side. */
export const CODEVALANCHE_RUST_HARDWARE_CONTRACT_VERSION = HARDWARE_CONTRACT_VERSION

/** The host binary's basename. Packaging must stage `<basename>.exe` under `<resourcesPath>/native/`. */
const CODEVALANCHE_RUST_HARDWARE_HOST_BASENAME = "codevalanche-hardware-host"

/** The env override, and the only supported way to point at a binary elsewhere. */
const CODEVALANCHE_RUST_HARDWARE_EXE_ENV = "CODEVALANCHE_DESKTOP_RUST_HARDWARE_EXE"

/** The capability grants the host demands before it will do the corresponding work. */
const CODEVALANCHE_RUST_HARDWARE_CAPABILITY_DISCOVER = "hardware.discover"
const CODEVALANCHE_RUST_HARDWARE_CAPABILITY_ADMIT = "hardware.admit"
const CODEVALANCHE_RUST_HARDWARE_CAPABILITY_TUNE = "hardware.tune"

/** Discovery reads a handful of registry keys; a host still silent after this long is hung, not slow. */
const CODEVALANCHE_RUST_HARDWARE_TIMEOUT_MS = 20_000

class CodevalancheRustHardwareHostUnavailableError extends Error {
  readonly code = "codevalanche_rust_hardware_host_unavailable"
  constructor(searched: readonly string[]) {
    super(
      "The Rust hardware-admission authority was selected but its executable is not present. Searched:\n" +
        searched.map((candidate) => `  - ${candidate}`).join("\n") +
        `\nBuild it with \`cargo build --release\` in desktop/native/rust/hardware-admission, or set ` +
        `${CODEVALANCHE_RUST_HARDWARE_EXE_ENV}. This is deliberately NOT a fallback to the TypeScript ` +
        "path: silently running a different implementation than the one selected is how a claim about " +
        "which code ran stops being true.",
    )
  }
}

export interface CodevalancheRustHardwareHostResolution {
  readonly repositoryRoot?: string
  readonly resourcesPath?: string
  readonly platform?: NodeJS.Platform
}

/**
 * Resolution order, most explicit first. Every candidate is reported in the
 * failure, so "it did not find it" is never a mystery.
 */
export function resolveCodevalancheRustHardwareHostExecutable(
  options: CodevalancheRustHardwareHostResolution = {},
  env: Readonly<Record<string, string | undefined>> = getEnvironment(),
): string {
  const binaryName = codevalancheDesktopPlatform(options.platform).executableName(CODEVALANCHE_RUST_HARDWARE_HOST_BASENAME)
  const candidates = [
    env[CODEVALANCHE_RUST_HARDWARE_EXE_ENV],
    options.resourcesPath
      ? path.join(/*turbopackIgnore: true*/ options.resourcesPath, "native", binaryName)
      : null,
    options.repositoryRoot
      ? path.join(
          options.repositoryRoot,
          "desktop",
          "native",
          "rust",
          "hardware-admission",
          "target",
          "release",
          binaryName,
        )
      : null,
  ].filter((candidate): candidate is string => typeof candidate === "string" && candidate.length > 0)

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new CodevalancheRustHardwareHostUnavailableError(candidates)
}

export interface CodevalancheRustHardwareHostOptions {
  /** Injected in tests; production resolves it through `resolveCodevalancheRustHardwareHostExecutable`. */
  readonly executablePath?: string
  /**
   * Where the production caller is running FROM, forwarded verbatim to
   * `resolveCodevalancheRustHardwareHostExecutable` when no `executablePath` is
   * injected. Without this, only the env override could ever resolve — a
   * packaged app would find no binary even with one sitting in its own
   * resources directory. Ignored when `executablePath` is provided.
   */
  readonly resolution?: CodevalancheRustHardwareHostResolution
  /** Source environment for exe override and the child's allowlist. Defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly timeoutMs?: number
}

type CodevalancheRustHardwareGpuDisposition =
  | "available"
  | "absent"
  | "vram_unreadable"
  | "unavailable"

interface CodevalancheRustHardwareFingerprintReceipt {
  readonly receiptVersion: typeof HARDWARE_FINGERPRINT_RECEIPT_VERSION
  readonly contractVersion: typeof HARDWARE_CONTRACT_VERSION
  readonly hostPid: number
  readonly hostVersion: string
  readonly fingerprintSource: "discovered" | "supplied"
  readonly discoveryElapsedMicros: number | null
  readonly fingerprintId: string
  readonly gpuDisposition: CodevalancheRustHardwareGpuDisposition
  readonly primaryGpuIndex: number | null
  readonly fingerprint: CodevalancheDesktopHardwareFingerprint
}

/**
 * Exactly one terminal outcome per one-shot session:
 *  - discovered/admitted: the answer frame PASSED the shipped wire door.
 *  - refused: the host answered a typed per-request `error` (e.g. an ungranted
 *    capability) and the session survived. Nothing was measured.
 *  - fatal: the host rejected the session itself (version mismatch, oversized
 *    frame) and exited non-zero, by its contract.
 *  - nonconforming: a frame ARRIVED but the wire door said no. Deliberately
 *    distinct from `crashed`: "the host answered garbage" and "the host died"
 *    need different fixes, and neither may be acted on.
 *  - crashed: no answer frame arrived at all (spawn failure, hang past the
 *    deadline, or exit without answering).
 */
export type CodevalancheRustHardwareDiscoveryOutcome =
  | {
      readonly kind: "discovered"
      readonly fingerprint: CodevalancheDesktopHardwareFingerprint
      readonly elapsedMicros: number
      readonly hardwareReceipt: CodevalancheRustHardwareFingerprintReceipt
    }
  | { readonly kind: "refused"; readonly code: string; readonly detail: string }
  | { readonly kind: "fatal"; readonly code: string; readonly detail: string }
  | { readonly kind: "nonconforming"; readonly detail: string }
  | { readonly kind: "crashed"; readonly exitCode: number | null; readonly detail: string }

type CodevalancheRustHardwareAdmissionOutcome =
  | {
      readonly kind: "admitted"
      readonly judgement: CodevalancheDesktopLocalModelHardwareJudgement
      readonly fingerprintSource: "discovered" | "supplied"
      readonly hardwareReceipt: CodevalancheRustHardwareFingerprintReceipt
    }
  | { readonly kind: "refused"; readonly code: string; readonly detail: string }
  | { readonly kind: "fatal"; readonly code: string; readonly detail: string }
  | { readonly kind: "nonconforming"; readonly detail: string }
  | { readonly kind: "crashed"; readonly exitCode: number | null; readonly detail: string }

export type CodevalancheRustHardwareAutotuneOutcome =
  | {
      readonly kind: "tuned"
      readonly receipt: CodevalancheDesktopLocalModelAutotuneReceipt
      readonly fingerprintSource: "discovered" | "supplied"
      readonly hardwareReceipt: CodevalancheRustHardwareFingerprintReceipt
    }
  | { readonly kind: "refused"; readonly code: string; readonly detail: string }
  | { readonly kind: "fatal"; readonly code: string; readonly detail: string }
  | { readonly kind: "nonconforming"; readonly detail: string }
  | { readonly kind: "crashed"; readonly exitCode: number | null; readonly detail: string }

interface CodevalancheRustHardwareAdmissionRequest {
  readonly modelLabel: string
  /** `null` means the size is unknown — the host's ladder answers `unverified`, same as the TS judge. */
  readonly modelSizeBytes: number | null
  /** When supplied, the host judges THIS fingerprint; when absent, it discovers its own. */
  readonly fingerprint?: CodevalancheDesktopHardwareFingerprint
}

export interface CodevalancheRustHardwareAutotuneRequest {
  readonly modelLabel: string
  readonly modelSizeBytes: number | null
  readonly contextCeiling: number | null
  readonly gpuLayerCount: number | null
  /**
   * The model's own GGUF header figures, so the host prices a context token
   * from the weights instead of the flat 1 MiB reserve it falls back to.
   * Absent is honest and keeps the old conservative answer; the receipt names
   * which of the two decided the window.
   */
  readonly kvFacts?: CodevalancheDesktopLocalAiCatalogModelKvHeader | null
  readonly fingerprint?: CodevalancheDesktopHardwareFingerprint
}

type CodevalancheRustResourceBackend = "cpu" | "cuda" | "vulkan" | "metal"
type CodevalancheRustResourceKvCacheType = "f16" | "q8_0" | "q4_0"
type CodevalancheRustResourceLoadPlanEvaluation = "initial" | "pressure_reevaluation"
type CodevalancheRustResourceLoadPlanReasonCode =
  | "model_facts_invalid"
  | "unsupported_process_slots"
  | "requested_context_invalid"
  | "plan_derived"
  | "unsupported_platform"
  | "model_size_unknown"
  | "context_ceiling_unknown"
  | "gpu_layer_count_unknown"
  | "kv_estimate_unknown"
  | "total_ram_unknown"
  | "available_ram_unknown"
  | "codevalanche_ram_unknown"
  | "total_vram_unknown"
  | "available_vram_unknown"
  | "resource_snapshot_impossible"
  | "snapshot_fingerprint_mismatch"
  | "backend_capabilities_unknown"
  | "kv_cache_capabilities_unknown"
  | "memory_budget_insufficient"
  | "gpu_budget_insufficient"
  | "ram_pressure"
  | "arithmetic_overflow"

interface CodevalancheRustResourceEngineCapabilities {
  readonly backends: readonly CodevalancheRustResourceBackend[]
  readonly kvCacheTypes: readonly CodevalancheRustResourceKvCacheType[]
}

interface CodevalancheRustResourceLoadPlan {
  readonly backend: CodevalancheRustResourceBackend
  readonly contextSize: number
  readonly batchSize: number
  readonly microBatchSize: number
  readonly gpuLayers: number
  readonly kvCacheType: CodevalancheRustResourceKvCacheType
  readonly memoryBudgetBytes: number
}

/** The facts-v2 memory plan a load plan receipt can carry. Rust remains the sole memory arithmetic authority. */
interface CodevalancheMemoryPlanV2 extends Readonly<Record<string, unknown>> {
  readonly factsVersion: 2
  readonly selectedUsableContextTokens: number
  readonly argvContextTokens: number
  readonly allocatedCellsPerStream: number
  readonly launchAuthorized: false
}

export interface CodevalancheRustResourceLoadPlanReceipt {
  readonly estimationBasis: "undetermined" | "legacy_scalar_compatibility" | "facts_v2"
  readonly memoryV2: CodevalancheMemoryPlanV2 | null
  readonly receiptVersion: typeof HARDWARE_RESOURCE_LOAD_PLAN_RECEIPT_VERSION
  readonly evaluation: CodevalancheRustResourceLoadPlanEvaluation
  readonly outcome: "planned" | "refused"
  readonly reasonCode: CodevalancheRustResourceLoadPlanReasonCode
  readonly reason: string
  readonly fingerprintHash: string
  readonly measuredTotalRamBytes: number | null
  readonly measuredAvailableRamBytes: number | null
  readonly measuredCodevalancheRamBytes: number | null
  readonly measuredTotalVramBytes: number | null
  readonly measuredAvailableVramBytes: number | null
  readonly ramBudgetBytes: number | null
  readonly codevalancheRamBudgetBytes: number | null
  readonly vramBudgetBytes: number | null
  readonly modelResidentBytes: number | null
  readonly kvCacheBytes: number | null
  readonly estimatedPeakRamBytes: number | null
  readonly estimatedPeakVramBytes: number | null
  readonly capabilities: CodevalancheRustResourceEngineCapabilities
  readonly plan: CodevalancheRustResourceLoadPlan | null
}

export type CodevalancheRustResourceLoadPlanOutcome =
  | {
      readonly kind: "planned"
      readonly receipt: CodevalancheRustResourceLoadPlanReceipt
      readonly fingerprintSource: "discovered" | "supplied"
      readonly hardwareReceipt: CodevalancheRustHardwareFingerprintReceipt
    }
  | { readonly kind: "refused"; readonly code: string; readonly detail: string; readonly receipt?: CodevalancheRustResourceLoadPlanReceipt }
  | { readonly kind: "fatal"; readonly code: string; readonly detail: string }
  | { readonly kind: "nonconforming"; readonly detail: string }
  | { readonly kind: "crashed"; readonly exitCode: number | null; readonly detail: string }

/** One parsed frame from the host, plus how the session ended. */
type RustHardwareSession = {
  readonly frames: readonly Record<string, unknown>[]
  readonly exitCode: number | null
  readonly failure: string | null
}

/**
 * Runs one bounded stdio session: writes the hello, the request frames and a
 * shutdown, closes stdin (the host's documented exit path), and collects every
 * frame until exit. A deadline kills the child, so a hung host is a `crashed`
 * outcome carrying its own diagnosis rather than a stalled caller.
 */
async function runCodevalancheRustHardwareSession(input: {
  readonly grants: readonly string[]
  readonly requestFrames: readonly unknown[]
  readonly options: CodevalancheRustHardwareHostOptions
}): Promise<RustHardwareSession> {
  const sourceEnv = input.options.env ?? getEnvironment()
  const executablePath =
    input.options.executablePath ??
    resolveCodevalancheRustHardwareHostExecutable(input.options.resolution ?? {}, sourceEnv)
  const timeoutMs = input.options.timeoutMs ?? CODEVALANCHE_RUST_HARDWARE_TIMEOUT_MS

  return await new Promise<RustHardwareSession>((resolve) => {
    const args = input.grants.flatMap((grant) => ["--grant", grant])
    const child = spawnCodevalancheBackgroundProcess(executablePath, args, {
      stdio: ["pipe", "pipe", "ignore"],
      // The allowlist output IS the child's whole environment — same boundary
      // as every other Desktop-owned child process. No secrets travel.
      env: createSafeCodevalancheDesktopOsEnv(sourceEnv) as NodeJS.ProcessEnv,
    })

    const frames: Record<string, unknown>[] = []
    let settled = false

    const finish = (session: RustHardwareSession): void => {
      if (settled) return
      settled = true
      framer.halt()
      clearTimeout(deadline)
      resolve(session)
    }

    const deadline = setTimeout(() => {
      child.kill("SIGKILL")
      finish({ frames, exitCode: null, failure: `no exit within ${timeoutMs}ms` })
    }, timeoutMs)

    const framer = createCodevalancheNativeStdioLineFramer({
      onLine(line) {
        try {
          const frame = JSON.parse(line) as unknown
          if (frame && typeof frame === "object" && !Array.isArray(frame)) {
            frames.push(frame as Record<string, unknown>)
          }
        } catch { /* An unparseable line is not a frame. */ }
      },
      onOverflow() {
        finish({ frames, exitCode: null, failure: "hardware host stdout frame exceeded its byte limit" })
        child.kill("SIGKILL")
      },
    })
    child.stdout.on("data", (chunk: Buffer | string) => framer.push(chunk))

    child.on("error", (error) => finish({ frames, exitCode: null, failure: error.message }))
    child.on("close", (exitCode) => finish({ frames, exitCode, failure: null }))

    // A host that refuses mid-write exits before draining stdin, so the write
    // side gets EPIPE. That is the refusal working, not a client failure.
    child.stdin.on("error", () => {})
    for (const frame of [
      {
        type: "hello",
        contractVersion: CODEVALANCHE_RUST_HARDWARE_CONTRACT_VERSION,
        client: "codevalanche-desktop-rust-hardware-client",
      },
      ...input.requestFrames,
    ]) {
      child.stdin.write(`${JSON.stringify(frame)}\n`)
    }
    child.stdin.end()
  })
}

/** The terminal arms every session interprets the same way, before the answer-specific one. */
function interpretCommonFrames(
  session: RustHardwareSession,
  requestId: number,
): { readonly kind: "refused"; readonly code: string; readonly detail: string }
  | { readonly kind: "fatal"; readonly code: string; readonly detail: string }
  | { readonly kind: "crashed"; readonly exitCode: number | null; readonly detail: string }
  | null {
  const fatal = session.frames.find((frame) => frame.type === "fatal")
  if (fatal) {
    return { kind: "fatal", code: String(fatal.code ?? "unknown"), detail: String(fatal.detail ?? "") }
  }
  const refusal = session.frames.find(
    (frame) => frame.type === "error" && Number(frame.id) === requestId,
  )
  if (refusal) {
    return { kind: "refused", code: String(refusal.code ?? "unknown"), detail: String(refusal.detail ?? "") }
  }
  if (session.failure !== null) {
    return { kind: "crashed", exitCode: session.exitCode, detail: session.failure }
  }
  return null
}

export function readCodevalancheRustHardwareFingerprintReceipt(
  value: unknown,
): CodevalancheRustHardwareFingerprintReceipt | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.receiptVersion !== HARDWARE_FINGERPRINT_RECEIPT_VERSION || record.contractVersion !== CODEVALANCHE_RUST_HARDWARE_CONTRACT_VERSION) {
    return null
  }
  if (!Number.isSafeInteger(record.hostPid) || Number(record.hostPid) <= 0) return null
  if (typeof record.hostVersion !== "string" || !record.hostVersion.trim()) return null
  const fingerprintSource = record.fingerprintSource
  if (fingerprintSource !== "discovered" && fingerprintSource !== "supplied") return null
  const discoveryElapsedMicros = record.discoveryElapsedMicros === null
    ? null
    : Number.isSafeInteger(record.discoveryElapsedMicros) && Number(record.discoveryElapsedMicros) > 0
      ? Number(record.discoveryElapsedMicros)
      : undefined
  if (discoveryElapsedMicros === undefined) return null
  if (
    (fingerprintSource === "discovered" && discoveryElapsedMicros === null)
    || (fingerprintSource === "supplied" && discoveryElapsedMicros !== null)
  ) return null
  if (typeof record.fingerprintId !== "string" || !/^[0-9a-f]{16}$/u.test(record.fingerprintId)) {
    return null
  }
  const gpuDisposition = record.gpuDisposition
  if (
    gpuDisposition !== "available"
    && gpuDisposition !== "absent"
    && gpuDisposition !== "vram_unreadable"
    && gpuDisposition !== "unavailable"
  ) return null
  const primaryGpuIndex = record.primaryGpuIndex === null
    ? null
    : Number.isSafeInteger(record.primaryGpuIndex) && Number(record.primaryGpuIndex) >= 0
      ? Number(record.primaryGpuIndex)
      : undefined
  if (primaryGpuIndex === undefined) return null
  const fingerprint = readCodevalancheDesktopHardwareFingerprintDocument(record.fingerprint)
  if (!fingerprint) return null

  let expectedPrimaryGpuIndex: number | null = null
  for (let index = 0; index < fingerprint.gpus.length; index += 1) {
    const vram = fingerprint.gpus[index]?.vramBytes
    if (typeof vram !== "number") continue
    const current = expectedPrimaryGpuIndex === null
      ? null
      : fingerprint.gpus[expectedPrimaryGpuIndex]?.vramBytes
    if (typeof current !== "number" || vram > current) expectedPrimaryGpuIndex = index
  }
  const expectedGpuDisposition: CodevalancheRustHardwareGpuDisposition = expectedPrimaryGpuIndex !== null
    ? "available"
    : fingerprint.gpuProbeStatus === "observed" && fingerprint.gpus.length === 0
      ? "absent"
      : fingerprint.gpuProbeStatus === "observed"
        ? "vram_unreadable"
        : "unavailable"
  if (primaryGpuIndex !== expectedPrimaryGpuIndex || gpuDisposition !== expectedGpuDisposition) return null

  return {
    receiptVersion: HARDWARE_FINGERPRINT_RECEIPT_VERSION,
    contractVersion: CODEVALANCHE_RUST_HARDWARE_CONTRACT_VERSION,
    hostPid: Number(record.hostPid),
    hostVersion: record.hostVersion,
    fingerprintSource,
    discoveryElapsedMicros,
    fingerprintId: record.fingerprintId,
    gpuDisposition,
    primaryGpuIndex,
    fingerprint,
  }
}

// Astra 88: the facts-v2 memory plan codec (formerly codevalancheDesktopMemoryFactsWire.ts),
// kept beside its only reader. Shape/range codec only. Rust remains the sole memory arithmetic authority.
function hasSafeCodevalancheMemoryWireIntegers(value: unknown): boolean {
  if (typeof value === "number") return Number.isSafeInteger(value)
  if (Array.isArray(value)) return value.every(hasSafeCodevalancheMemoryWireIntegers)
  if (value && typeof value === "object") return Object.values(value).every(hasSafeCodevalancheMemoryWireIntegers)
  return true
}
type MemoryWireRow = Record<string, unknown>
function isMemoryWireRow(value: unknown): value is MemoryWireRow { return value !== null && typeof value === "object" && !Array.isArray(value) }
function isMemoryWireCount(value: unknown, positive = false): value is number { return Number.isSafeInteger(value) && Number(value) >= (positive ? 1 : 0) }
function hasExactMemoryWireFields(value: MemoryWireRow, required: readonly string[]): boolean { return required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key)) }
function isMemoryWireDigest(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value) }
function isMemoryWireText(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 256 }
const MEMORY_WIRE_COMPONENT_BYTES = ["sourceWeightTensorBytes", "sharedWeightCopyUpperBoundBytes", "embeddingTensorBytes", "outputTensorBytes", "skippedMtpTensorBytes", "cpuWeightTensorBytes", "gpuWeightTensorBytes", "cpuAttentionTensorBytes", "gpuAttentionTensorBytes", "cpuRecurrentTensorBytes", "gpuRecurrentTensorBytes", "attentionBytesPerCellOneStream", "convElementsPerLayer", "recurrentElementsPerLayer", "uncappedAttentionTensorBytes"] as const
const MEMORY_WIRE_RUNTIME_COSTS = ["backend_tensor_repacking", "backend_fallback_residency", "staging_transfer_buffers", "graph_scratch_buffers", "mmap_host_residency", "backend_runtime_overhead", "mtp_execution_cache_when_enabled", "legacy_dense_swa_cache_assumption", "shared_weight_buffer_reuse", "flash_attention_runtime_resolution"]
function readCodevalancheMemoryPlanV2(value: unknown): CodevalancheMemoryPlanV2 | null {
  if (!isMemoryWireRow(value) || !hasSafeCodevalancheMemoryWireIntegers(value)
    || !hasExactMemoryWireFields(value, ["factsVersion", "artifact", "runtimeLayout", "requestedContextTokens", "selectedUsableContextTokens", "argvContextTokens", "allocatedCellsPerStream", "slidingWindowCells", "streamCount", "hostProcessSlots", "components", "reservePolicy", "launchAuthorized", "missingQualification"])
    || value.factsVersion !== 2 || value.launchAuthorized !== false || value.streamCount !== 1 || value.hostProcessSlots !== 1
    || !isMemoryWireCount(value.slidingWindowCells) || !isMemoryWireCount(value.selectedUsableContextTokens, true) || !isMemoryWireCount(value.argvContextTokens, true) || !isMemoryWireCount(value.allocatedCellsPerStream, true)
    || (value.requestedContextTokens !== null && !isMemoryWireCount(value.requestedContextTokens, true))
    || value.argvContextTokens !== value.selectedUsableContextTokens || value.allocatedCellsPerStream < value.selectedUsableContextTokens
    || !Array.isArray(value.missingQualification) || !value.missingQualification.length || !value.missingQualification.every(isMemoryWireText)) return null
  const artifact = value.artifact
  if (!isMemoryWireRow(artifact) || !hasExactMemoryWireFields(artifact, ["sha256", "sizeBytes", "headerDirectorySha256"]) || !isMemoryWireDigest(artifact.sha256) || !isMemoryWireDigest(artifact.headerDirectorySha256) || !isMemoryWireCount(artifact.sizeBytes, true)) return null
  const layout = value.runtimeLayout
  if (!isMemoryWireRow(layout) || !hasExactMemoryWireFields(layout, ["profileVersion", "layoutId", "sourceCommit", "packDescriptorSha256", "dialectId", "flashAttention", "cacheTypeK", "cacheTypeV", "sequenceCount", "recurrentRollbackStates", "kvUnified", "offloadKqv", "swaFull", "loadMtp"])
    || layout.profileVersion !== 1 || layout.layoutId !== "llama_cpp_b10453" || layout.sourceCommit !== "3cb7ffb1a1f612d5e4a46244ae5a3c77ad934a70"
    || !isMemoryWireDigest(layout.packDescriptorSha256) || !isMemoryWireText(layout.dialectId) || !["enabled", "disabled", "auto_tensor_layout"].includes(String(layout.flashAttention))
    || layout.cacheTypeK !== "f16" || layout.cacheTypeV !== "f16" || layout.sequenceCount !== 1 || layout.recurrentRollbackStates !== 0
    || !["kvUnified", "offloadKqv", "swaFull", "loadMtp"].every(key => typeof layout[key] === "boolean")) return null
  const components = value.components
  if (!isMemoryWireRow(components) || !hasExactMemoryWireFields(components, ["outputTiedToEmbedding", "cacheTensorUpperBound", "layers", "placementPositionCount", "maskProvenance", ...MEMORY_WIRE_COMPONENT_BYTES, "recurrentRows", "unresolvedRuntimeCosts", "evidenceLevel"])
    || !MEMORY_WIRE_COMPONENT_BYTES.every(key => isMemoryWireCount(components[key])) || !isMemoryWireCount(components.placementPositionCount, true) || components.recurrentRows !== 1
    || !["dense", "explicit_gguf", "gguf_interval", "pinned_runtime_default_interval"].includes(String(components.maskProvenance))
    || typeof components.outputTiedToEmbedding !== "boolean" || typeof components.cacheTensorUpperBound !== "boolean"
    || !["tensor_arithmetic_only_not_launch_admission", "tensor_arithmetic_with_explicit_upper_bounds"].includes(String(components.evidenceLevel))
    || !Array.isArray(components.unresolvedRuntimeCosts) || !components.unresolvedRuntimeCosts.every(code => MEMORY_WIRE_RUNTIME_COSTS.includes(String(code)))
    || !Array.isArray(components.layers) || components.layers.length > 4096) return null
  for (const layer of components.layers) {
    if (!isMemoryWireRow(layer) || !hasExactMemoryWireFields(layer, ["position", "kind", "weightPlacement", "cachePlacement", "weightTensorBytes", "attentionTensorBytes", "recurrentTensorBytes"])
      || !["position", "weightTensorBytes", "attentionTensorBytes", "recurrentTensorBytes"].every(key => isMemoryWireCount(layer[key]))
      || !["attention", "recurrent", "mtp"].includes(String(layer.kind)) || !["cpu", "gpu", "skip"].includes(String(layer.weightPlacement))
      || !["cpu", "gpu", "skip"].includes(String(layer.cachePlacement))) return null
  }
  const reserve = value.reservePolicy
  const reserveBytes = ["hostFullFileChargeBytes", "hostWeightOverheadBytes", "hostRuntimeReserveBytes", "hostBatchReserveBytes", "hostSharedTensorCopyUpperBoundBytes", "gpuWeightOverheadBytes", "gpuMicrobatchReserveBytes"]
  if (!isMemoryWireRow(reserve) || !hasExactMemoryWireFields(reserve, ["policyId", ...reserveBytes, "qualification"])
    || !reserveBytes.every(key => isMemoryWireCount(reserve[key])) || reserve.policyId !== "existing_resource_load_plan_reserves_v1"
    || reserve.qualification !== "retained_policy_estimate_not_measured_backend_bound") return null
  return value as CodevalancheMemoryPlanV2
}

const CODEVALANCHE_RUST_RESOURCE_BACKENDS = ["cpu", "cuda", "vulkan", "metal"] as const
const CODEVALANCHE_RUST_RESOURCE_KV_CACHE_TYPES = ["f16", "q8_0", "q4_0"] as const
const CODEVALANCHE_RUST_RESOURCE_REASON_CODES = [
  "model_facts_invalid",
  "unsupported_process_slots",
  "requested_context_invalid",
  "plan_derived",
  "unsupported_platform",
  "model_size_unknown",
  "context_ceiling_unknown",
  "gpu_layer_count_unknown",
  "kv_estimate_unknown",
  "total_ram_unknown",
  "available_ram_unknown",
  "codevalanche_ram_unknown",
  "total_vram_unknown",
  "available_vram_unknown",
  "resource_snapshot_impossible",
  "snapshot_fingerprint_mismatch",
  "backend_capabilities_unknown",
  "kv_cache_capabilities_unknown",
  "memory_budget_insufficient",
  "gpu_budget_insufficient",
  "ram_pressure",
  "arithmetic_overflow",
] as const

function readCodevalancheRustOptionalPositiveInteger(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return null
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : undefined
}

/**
 * Strict transport door for the Rust resource authority. This validates shape
 * and cross-field consistency only; it deliberately contains no budget,
 * backend, context, batch, microbatch, KV or offload selection policy.
 */
export function readCodevalancheRustResourceLoadPlanReceipt(
  value: unknown,
): CodevalancheRustResourceLoadPlanReceipt | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.receiptVersion !== HARDWARE_RESOURCE_LOAD_PLAN_RECEIPT_VERSION || !hasSafeCodevalancheMemoryWireIntegers(record) || !Object.hasOwn(record, "memoryV2")) return null
  const estimationBasis = record.estimationBasis
  if (estimationBasis !== "undetermined" && estimationBasis !== "legacy_scalar_compatibility" && estimationBasis !== "facts_v2") return null
  const memoryV2 = record.memoryV2 === null ? null : readCodevalancheMemoryPlanV2(record.memoryV2)
  if (record.memoryV2 !== null && memoryV2 === null) return null
  const evaluation = record.evaluation
  if (evaluation !== "initial" && evaluation !== "pressure_reevaluation") return null
  const outcome = record.outcome
  if (outcome !== "planned" && outcome !== "refused") return null
  const reasonCode = record.reasonCode
  if (!(CODEVALANCHE_RUST_RESOURCE_REASON_CODES as readonly unknown[]).includes(reasonCode)) return null
  if (typeof record.reason !== "string" || !record.reason.trim() || record.reason.length > 512) return null
  if (typeof record.fingerprintHash !== "string" || !/^[0-9a-f]{16}$/u.test(record.fingerprintHash)) return null

  const numericFields = [
    "measuredTotalRamBytes",
    "measuredAvailableRamBytes",
    "measuredCodevalancheRamBytes",
    "measuredTotalVramBytes",
    "measuredAvailableVramBytes",
    "ramBudgetBytes",
    "codevalancheRamBudgetBytes",
    "vramBudgetBytes",
    "modelResidentBytes",
    "kvCacheBytes",
    "estimatedPeakRamBytes",
    "estimatedPeakVramBytes",
  ] as const
  const numbers = Object.fromEntries(numericFields.map((field) => [
    field,
    record[field] === null ? null : Number.isSafeInteger(record[field]) && Number(record[field]) >= 0 ? Number(record[field]) : undefined,
  ])) as Record<(typeof numericFields)[number], number | null | undefined>
  if (numericFields.some((field) => numbers[field] === undefined)) return null

  if (!record.capabilities || typeof record.capabilities !== "object" || Array.isArray(record.capabilities)) return null
  const capabilitiesRecord = record.capabilities as Record<string, unknown>
  if (!Array.isArray(capabilitiesRecord.backends) || !Array.isArray(capabilitiesRecord.kvCacheTypes)) return null
  if (capabilitiesRecord.backends.length > CODEVALANCHE_RUST_RESOURCE_BACKENDS.length
    || capabilitiesRecord.kvCacheTypes.length > CODEVALANCHE_RUST_RESOURCE_KV_CACHE_TYPES.length) return null
  if (capabilitiesRecord.backends.some(
    (backend) => !(CODEVALANCHE_RUST_RESOURCE_BACKENDS as readonly unknown[]).includes(backend),
  )) return null
  if (capabilitiesRecord.kvCacheTypes.some(
    (cache) => !(CODEVALANCHE_RUST_RESOURCE_KV_CACHE_TYPES as readonly unknown[]).includes(cache),
  )) return null
  if (new Set(capabilitiesRecord.backends).size !== capabilitiesRecord.backends.length
    || new Set(capabilitiesRecord.kvCacheTypes).size !== capabilitiesRecord.kvCacheTypes.length) return null
  const capabilities: CodevalancheRustResourceEngineCapabilities = {
    backends: capabilitiesRecord.backends as CodevalancheRustResourceBackend[],
    kvCacheTypes: capabilitiesRecord.kvCacheTypes as CodevalancheRustResourceKvCacheType[],
  }

  let plan: CodevalancheRustResourceLoadPlan | null = null
  if (record.plan !== null && record.plan !== undefined) {
    if (typeof record.plan !== "object" || Array.isArray(record.plan)) return null
    const planRecord = record.plan as Record<string, unknown>
    const contextSize = readCodevalancheRustOptionalPositiveInteger(planRecord.contextSize)
    const batchSize = readCodevalancheRustOptionalPositiveInteger(planRecord.batchSize)
    const microBatchSize = readCodevalancheRustOptionalPositiveInteger(planRecord.microBatchSize)
    const memoryBudgetBytes = readCodevalancheRustOptionalPositiveInteger(planRecord.memoryBudgetBytes)
    const gpuLayers = Number.isSafeInteger(planRecord.gpuLayers) && Number(planRecord.gpuLayers) >= 0
      ? Number(planRecord.gpuLayers)
      : undefined
    const backend = planRecord.backend
    const kvCacheType = planRecord.kvCacheType
    if (
      contextSize == null
      || batchSize == null
      || microBatchSize == null
      || memoryBudgetBytes == null
      || gpuLayers === undefined
      || !(CODEVALANCHE_RUST_RESOURCE_BACKENDS as readonly unknown[]).includes(backend)
      || !(CODEVALANCHE_RUST_RESOURCE_KV_CACHE_TYPES as readonly unknown[]).includes(kvCacheType)
      || microBatchSize > batchSize
    ) return null
    plan = {
      backend: backend as CodevalancheRustResourceBackend,
      contextSize,
      batchSize,
      microBatchSize,
      gpuLayers,
      kvCacheType: kvCacheType as CodevalancheRustResourceKvCacheType,
      memoryBudgetBytes,
    }
  }

  if (outcome === "planned") {
    if (reasonCode !== "plan_derived" || plan === null) return null
    if (estimationBasis !== (memoryV2 ? "facts_v2" : "legacy_scalar_compatibility")) return null
    if (memoryV2 && (memoryV2.selectedUsableContextTokens !== plan.contextSize || memoryV2.argvContextTokens !== plan.contextSize)) return null
    const absentCpuGpuMeasurement = plan.backend === "cpu" && plan.gpuLayers === 0
      && numbers.vramBudgetBytes === 0 && numbers.estimatedPeakVramBytes === 0
    if (numericFields.some((field) => numbers[field] === null
      && !(absentCpuGpuMeasurement && (field === "measuredTotalVramBytes" || field === "measuredAvailableVramBytes")))) return null
    if ((numbers.measuredAvailableRamBytes as number) > (numbers.measuredTotalRamBytes as number)
      || (numbers.measuredAvailableVramBytes as number) > (numbers.measuredTotalVramBytes as number)
      || (numbers.ramBudgetBytes as number) > (numbers.measuredAvailableRamBytes as number)
      || (numbers.codevalancheRamBudgetBytes as number) > (numbers.measuredTotalRamBytes as number)
      || (numbers.vramBudgetBytes as number) > (numbers.measuredAvailableVramBytes as number)) return null
    if (plan.backend === "cpu" && (plan.gpuLayers !== 0 || numbers.estimatedPeakVramBytes !== 0)) return null
    // The stable selection ceiling and the current admission budget differ
    // when other programs hold RAM. Both must remain physically bounded.
    if (plan.memoryBudgetBytes < (numbers.ramBudgetBytes as number)
      || plan.memoryBudgetBytes > (numbers.measuredTotalRamBytes as number)) return null
    if ((numbers.estimatedPeakRamBytes as number) > (numbers.ramBudgetBytes as number)) return null
    if ((numbers.estimatedPeakVramBytes as number) > (numbers.vramBudgetBytes as number)) return null
    if (!capabilities.backends.includes(plan.backend) || !capabilities.kvCacheTypes.includes(plan.kvCacheType)) return null
  } else if (reasonCode === "plan_derived" || plan !== null) {
    return null
  }

  return {
    receiptVersion: HARDWARE_RESOURCE_LOAD_PLAN_RECEIPT_VERSION,
    estimationBasis,
    memoryV2,
    evaluation,
    outcome,
    reasonCode: reasonCode as CodevalancheRustResourceLoadPlanReasonCode,
    reason: record.reason,
    fingerprintHash: record.fingerprintHash,
    measuredTotalRamBytes: numbers.measuredTotalRamBytes ?? null,
    measuredAvailableRamBytes: numbers.measuredAvailableRamBytes ?? null,
    measuredCodevalancheRamBytes: numbers.measuredCodevalancheRamBytes ?? null,
    measuredTotalVramBytes: numbers.measuredTotalVramBytes ?? null,
    measuredAvailableVramBytes: numbers.measuredAvailableVramBytes ?? null,
    ramBudgetBytes: numbers.ramBudgetBytes ?? null,
    codevalancheRamBudgetBytes: numbers.codevalancheRamBudgetBytes ?? null,
    vramBudgetBytes: numbers.vramBudgetBytes ?? null,
    modelResidentBytes: numbers.modelResidentBytes ?? null,
    kvCacheBytes: numbers.kvCacheBytes ?? null,
    estimatedPeakRamBytes: numbers.estimatedPeakRamBytes ?? null,
    estimatedPeakVramBytes: numbers.estimatedPeakVramBytes ?? null,
    capabilities,
    plan,
  }
}
/**
 * Serializes a fingerprint into the wire shape the host's `admit` frame
 * accepts: exactly the contract fields, no additive TS-side diagnostics. The
 * same rename-free pass-through the conformance suite uses, kept explicit so a
 * shape drift fails loudly instead of being papered over.
 */
function toWireFingerprint(fingerprint: CodevalancheDesktopHardwareFingerprint): Record<string, unknown> {
  return {
    version: fingerprint.version,
    totalRamBytes: fingerprint.totalRamBytes,
    logicalCpuCount: fingerprint.logicalCpuCount,
    gpus: fingerprint.gpus.map((gpu) => ({
      name: gpu.name,
      vramBytes: gpu.vramBytes,
      driverVersion: gpu.driverVersion,
    })),
    maxVramBytes: fingerprint.maxVramBytes,
    hasUnreadableVram: fingerprint.hasUnreadableVram,
    gpuProbeStatus: fingerprint.gpuProbeStatus,
  }
}

/** One-shot: the host reads THIS machine and answers a fingerprint, graded by the wire door. */
export async function runCodevalancheRustHardwareDiscovery(
  options: CodevalancheRustHardwareHostOptions = {},
): Promise<CodevalancheRustHardwareDiscoveryOutcome> {
  const session = await runCodevalancheRustHardwareSession({
    grants: [CODEVALANCHE_RUST_HARDWARE_CAPABILITY_DISCOVER],
    requestFrames: [
      { type: "discover", id: 1 },
      { type: "shutdown", id: 2 },
    ],
    options,
  })
  const common = interpretCommonFrames(session, 1)
  if (common) return common
  const frame = session.frames.find((candidate) => candidate.type === "discovery")
  if (!frame) {
    return {
      kind: "crashed",
      exitCode: session.exitCode,
      detail: "the hardware host exited without a discovery, error or fatal frame",
    }
  }
  const discovery = readCodevalancheDesktopHardwareDiscovery(frame)
  if (!discovery) {
    return {
      kind: "nonconforming",
      detail: "the discovery frame did not pass readCodevalancheDesktopHardwareDiscovery; it is refused, not repaired",
    }
  }
  const hardwareReceipt = readCodevalancheRustHardwareFingerprintReceipt(frame.hardwareReceipt)
  if (
    !hardwareReceipt
    || hardwareReceipt.fingerprintSource !== "discovered"
    || hardwareReceipt.discoveryElapsedMicros !== discovery.elapsedMicros
    || JSON.stringify(hardwareReceipt.fingerprint) !== JSON.stringify(discovery.fingerprint)
  ) {
    return {
      kind: "nonconforming",
      detail: "the discovery hardware receipt does not bind the discovered fingerprint and elapsed measurement",
    }
  }
  return {
    kind: "discovered",
    fingerprint: discovery.fingerprint,
    elapsedMicros: discovery.elapsedMicros,
    hardwareReceipt,
  }
}

/**
 * One-shot: the host judges a model, against a supplied fingerprint or its own
 * discovery, graded by the wire door. Grants are minimal: discovery capability
 * is requested only when the host will actually have to discover.
 */
export async function runCodevalancheRustHardwareAdmission(
  request: CodevalancheRustHardwareAdmissionRequest,
  options: CodevalancheRustHardwareHostOptions = {},
): Promise<CodevalancheRustHardwareAdmissionOutcome> {
  const supplied = request.fingerprint !== undefined
  const session = await runCodevalancheRustHardwareSession({
    grants: supplied
      ? [CODEVALANCHE_RUST_HARDWARE_CAPABILITY_ADMIT]
      : [CODEVALANCHE_RUST_HARDWARE_CAPABILITY_DISCOVER, CODEVALANCHE_RUST_HARDWARE_CAPABILITY_ADMIT],
    requestFrames: [
      {
        type: "admit",
        id: 1,
        model: { label: request.modelLabel, sizeBytes: request.modelSizeBytes },
        ...(request.fingerprint ? { fingerprint: toWireFingerprint(request.fingerprint) } : {}),
      },
      { type: "shutdown", id: 2 },
    ],
    options,
  })
  const common = interpretCommonFrames(session, 1)
  if (common) return common
  const frame = session.frames.find((candidate) => candidate.type === "admission")
  if (!frame) {
    return {
      kind: "crashed",
      exitCode: session.exitCode,
      detail: "the hardware host exited without an admission, error or fatal frame",
    }
  }
  const admission = readCodevalancheDesktopHardwareAdmission(frame)
  if (!admission) {
    return {
      kind: "nonconforming",
      detail: "the admission frame did not pass readCodevalancheDesktopHardwareAdmission; it is refused, not repaired",
    }
  }
  const hardwareReceipt = readCodevalancheRustHardwareFingerprintReceipt(frame.hardwareReceipt)
  if (!hardwareReceipt || hardwareReceipt.fingerprintSource !== admission.fingerprintSource) {
    return {
      kind: "nonconforming",
      detail: "the admission hardware receipt does not bind the fingerprint source used for the judgement",
    }
  }
  return {
    kind: "admitted",
    judgement: admission.judgement,
    fingerprintSource: admission.fingerprintSource,
    hardwareReceipt,
  }
}

/** One-shot: derive a bounded tuning receipt from admitted metadata and measured hardware. */
export async function runCodevalancheRustHardwareAutotune(
  request: CodevalancheRustHardwareAutotuneRequest,
  options: CodevalancheRustHardwareHostOptions = {},
): Promise<CodevalancheRustHardwareAutotuneOutcome> {
  const supplied = request.fingerprint !== undefined
  const session = await runCodevalancheRustHardwareSession({
    grants: supplied
      ? [CODEVALANCHE_RUST_HARDWARE_CAPABILITY_TUNE]
      : [CODEVALANCHE_RUST_HARDWARE_CAPABILITY_DISCOVER, CODEVALANCHE_RUST_HARDWARE_CAPABILITY_TUNE],
    requestFrames: [
      {
        type: "tune",
        id: 1,
        model: {
          label: request.modelLabel,
          sizeBytes: request.modelSizeBytes,
          contextCeiling: request.contextCeiling,
          gpuLayerCount: request.gpuLayerCount,
          // Omitted rather than sent as null when the caller has no header: the
          // host's field is `Option<ModelKvFacts>` with a serde default, and a
          // request that names nothing is how it learns to keep its flat
          // reserve.
          ...(request.kvFacts ? { kvFacts: request.kvFacts } : {}),
        },
        ...(request.fingerprint ? { fingerprint: toWireFingerprint(request.fingerprint) } : {}),
      },
      { type: "shutdown", id: 2 },
    ],
    options,
  })
  const common = interpretCommonFrames(session, 1)
  if (common) return common
  const frame = session.frames.find((candidate) => candidate.type === "autotune")
  if (!frame) {
    return {
      kind: "crashed",
      exitCode: session.exitCode,
      detail: "the hardware host exited without an autotune, error or fatal frame",
    }
  }
  const autotune = readCodevalancheDesktopHardwareAutotune(frame)
  if (!autotune) {
    return {
      kind: "nonconforming",
      detail: "the autotune frame did not pass readCodevalancheDesktopHardwareAutotune; it is refused, not repaired",
    }
  }
  const hardwareReceipt = readCodevalancheRustHardwareFingerprintReceipt(frame.hardwareReceipt)
  if (!hardwareReceipt || hardwareReceipt.fingerprintSource !== autotune.fingerprintSource) {
    return {
      kind: "nonconforming",
      detail: "the autotune hardware receipt does not bind the fingerprint source used for the plan",
    }
  }
  if (
    hardwareReceipt.fingerprint.totalRamBytes !== (autotune.receipt.measuredRamBytes ?? "unknown")
    || hardwareReceipt.fingerprint.maxVramBytes !== (autotune.receipt.measuredVramBytes ?? "unknown")
  ) {
    return {
      kind: "nonconforming",
      detail: "the autotune hardware receipt does not match the RAM/VRAM measurements in the plan receipt",
    }
  }
  return {
    kind: "tuned",
    receipt: autotune.receipt,
    fingerprintSource: autotune.fingerprintSource,
    hardwareReceipt,
  }
}
