import { formatCodevalancheBytes as formatSharedBytes } from "../../localization/codevalancheDisplayFormat.ts"
import os from "node:os"

import {
  findCodevalancheDesktopLocalAiCatalogModel,
  type CodevalancheDesktopLocalAiCatalogModel,
} from "../codevalancheDesktopLocalAiCatalog.ts"
import {
  buildCodevalancheEngineArchitectureUnavailableReason,
  isCodevalancheEngineArchitectureRunnable,
} from "./codevalancheDesktopManagedLocalEngineArchitecture.ts"
import {
  CODEVALANCHE_DESKTOP_HARDWARE_FINGERPRINT_UNKNOWN,
  CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN,
  formatCodevalancheDesktopFingerprintBytes,
  formatCodevalancheDesktopFingerprintText,
  selectCodevalancheDesktopPrimaryGpu,
  type CodevalancheDesktopHardwareFingerprint,
  type CodevalancheDesktopLocalModelHardwareJudgement,
  type CodevalancheDesktopLocalModelHardwareVerdict,
} from "../codevalancheDesktopHardwareFingerprint.ts"
import type { CodevalancheDesktopLocalAiRuntimeState } from "./codevalancheDesktopLocalAiRuntimeLifecycleClient.ts"

/**
 * Compatibility for a model that is already installed.
 *
 * Three rules this file exists to enforce:
 *   - `blocked` requires proof (an architecture this engine build cannot
 *     load). A missing GPU is not proof: llama.cpp has a CPU path.
 *   - anything we cannot observe stays `null` and renders as "Unavailable" —
 *     never 0, never a guess dressed up as a measurement.
 *   - sizing advice is an ESTIMATE, labelled as such, and never becomes an
 *     admission decision.
 */
type CodevalancheDesktopLocalAiCompatibilityVerdict = "runnable" | "blocked" | "unknown"

type CodevalancheDesktopLocalAiCompatibilityFact = {
  readonly id: string
  readonly label: string
  /** `null` means unobserved. Consumers must render "Unavailable". */
  readonly value: string | null
  readonly kind: "observed" | "estimate"
}

export type CodevalancheDesktopLocalAiCompatibility = {
  readonly modelId: string
  readonly verdict: CodevalancheDesktopLocalAiCompatibilityVerdict
  readonly blockedReason: string | null
  readonly facts: readonly CodevalancheDesktopLocalAiCompatibilityFact[]
  /**
   * Fingerprint-v1 sizing answer, kept SEPARATE from `verdict` on purpose.
   * `verdict` is the admission decision and still blocks only on proof (an
   * architecture this engine cannot load). `hardwareVerdict` is advice about
   * whether this PC can hold the model, and its `unverified` value never
   * blocks anything - it is a label, not a gate.
   */
  readonly hardwareVerdict: CodevalancheDesktopLocalModelHardwareVerdict
  readonly hardwareReason: string
}

export type CodevalancheDesktopLocalAiCompatibilityDependencies = {
  readonly arch?: () => string
  readonly hardwareFingerprint?: CodevalancheDesktopHardwareFingerprint
  readonly hardwareJudgements?: Readonly<Record<string, CodevalancheDesktopLocalModelHardwareJudgement>>
}

export function buildCodevalancheDesktopLocalAiCompatibility(
  modelTag: string,
  runtime: CodevalancheDesktopLocalAiRuntimeState | null,
  deps: CodevalancheDesktopLocalAiCompatibilityDependencies = {},
): CodevalancheDesktopLocalAiCompatibility {
  const model = findCodevalancheDesktopLocalAiCatalogModel(modelTag)
  if (!model) {
    return {
      modelId: modelTag,
      verdict: "unknown",
      blockedReason: null,
      facts: [],
      hardwareVerdict: "unverified",
      hardwareReason: `Codevalanche does not recognise ${modelTag}, so it cannot check this PC against it.`,
    }
  }
  const architectureRunnable = isCodevalancheEngineArchitectureRunnable(model.tag)
  const observedRuntime = runtime && runtime.tag === model.tag && runtime.modelReady ? runtime : null
  const fingerprint = deps.hardwareFingerprint ?? CODEVALANCHE_DESKTOP_HARDWARE_FINGERPRINT_UNKNOWN
  const hardware = deps.hardwareJudgements?.[model.modelId] ?? missingHardwareJudgement(model.label)
  return {
    modelId: model.modelId,
    verdict: architectureRunnable ? "runnable" : "blocked",
    blockedReason: architectureRunnable ? null : buildCodevalancheEngineArchitectureUnavailableReason(model.label),
    facts: buildCodevalancheDesktopLocalAiCompatibilityFacts(model, observedRuntime, deps, fingerprint, hardware),
    hardwareVerdict: hardware.verdict,
    hardwareReason: hardware.reason,
  }
}

function buildCodevalancheDesktopLocalAiCompatibilityFacts(
  model: CodevalancheDesktopLocalAiCatalogModel,
  runtime: CodevalancheDesktopLocalAiRuntimeState | null,
  deps: CodevalancheDesktopLocalAiCompatibilityDependencies,
  fingerprint: CodevalancheDesktopHardwareFingerprint,
  hardware: CodevalancheDesktopLocalModelHardwareJudgement,
): CodevalancheDesktopLocalAiCompatibilityFact[] {
  const diagnostics = runtime?.diagnostics ?? null
  const totalRamBytes = typeof fingerprint.totalRamBytes === "number" ? fingerprint.totalRamBytes : 0
  const logicalCpuCount = typeof fingerprint.logicalCpuCount === "number" ? fingerprint.logicalCpuCount : 0
  const primaryGpu = selectCodevalancheDesktopPrimaryGpu(fingerprint)
  return [
    fact("architecture", "CPU architecture", (deps.arch ?? os.arch)(), "observed"),
    fact("modelArchitecture", "Model architecture", model.architecture ?? null, "observed"),
    fact("systemMemory", "System memory", formatCodevalancheDesktopMemoryLabel(totalRamBytes), "observed"),
    fact("logicalCpus", "Logical CPUs", logicalCpuCount > 0 ? String(logicalCpuCount) : null, "observed"),
    fact("artifactSize", "Model file size", formatCodevalancheDesktopBytes(model.gguf?.sizeBytes ?? null), "observed"),
    // Fingerprint v1. These come from the SYSTEM probe, so they are present
    // before anything is loaded - unlike the `devices`/`deviceMemory` facts
    // below, which only exist once the engine has a model in memory. Every one
    // of them is `null` when unread; none of them is ever 0.
    fact(
      "systemGpu",
      "Graphics card",
      primaryGpu ? formatCodevalancheDesktopFingerprintText(primaryGpu.name) : null,
      "observed",
    ),
    fact(
      "systemGpuMemory",
      "Graphics memory",
      formatCodevalancheDesktopFingerprintBytes(fingerprint.maxVramBytes),
      "observed",
    ),
    fact(
      "systemGpuDriver",
      "Graphics driver",
      primaryGpu ? formatCodevalancheDesktopFingerprintText(primaryGpu.driverVersion) : null,
      "observed",
    ),
    fact("backend", "Backend", formatCodevalancheDesktopBackend(diagnostics?.actualGpu), "observed"),
    fact("devices", "GPU device", diagnostics?.devices?.length ? diagnostics.devices.join(", ") : null, "observed"),
    fact("deviceMemory", "Device memory", formatCodevalancheDesktopVram(diagnostics?.vramAfterLoad), "observed"),
    fact(
      "layersOffloaded",
      "Layers offloaded",
      formatCodevalancheDesktopLayers(diagnostics?.gpuLayers ?? null, diagnostics?.totalLayers ?? null),
      "observed",
    ),
    fact(
      "contextSize",
      "Loaded context",
      typeof diagnostics?.contextSize === "number" ? `${diagnostics.contextSize} tokens` : null,
      "observed",
    ),
    fact(
      "memoryHeadroom",
      "Estimated memory needed",
      formatCodevalancheDesktopEstimatedFootprint(hardware.requiredBytes),
      "estimate",
    ),
  ]
}

function fact(
  id: string,
  label: string,
  value: string | null,
  kind: CodevalancheDesktopLocalAiCompatibilityFact["kind"],
): CodevalancheDesktopLocalAiCompatibilityFact {
  return { id, label, value: value && value.trim() ? value : null, kind }
}

/** A file or download size in decimal units, the publisher's figure (Hugging Face, catalog). */
export function formatCodevalancheDesktopBytes(bytes: number | null | undefined): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return null
  return formatSharedBytes(bytes, { base: 1000, wholeFromTen: true })
}

/** Installed memory (RAM, VRAM) keeps binary units: a 16 GiB card reads "16 GB", as the hardware is sold. */
function formatCodevalancheDesktopMemoryLabel(bytes: number | null | undefined): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return null
  return formatSharedBytes(bytes, { wholeFromTen: true })
}

function formatCodevalancheDesktopBackend(actualGpu: string | false | null | undefined): string | null {
  if (actualGpu === undefined || actualGpu === null) return null
  if (actualGpu === false) return "CPU"
  return actualGpu.trim() ? actualGpu : null
}

function formatCodevalancheDesktopVram(vram: unknown): string | null {
  if (!vram || typeof vram !== "object" || Array.isArray(vram)) return null
  const record = vram as Record<string, unknown>
  const total = typeof record.total === "number" ? record.total : null
  const used = typeof record.used === "number" ? record.used : null
  if (total === null || total <= 0) return null
  const totalLabel = formatCodevalancheDesktopMemoryLabel(total)
  if (used === null) return totalLabel
  return `${formatCodevalancheDesktopMemoryLabel(used) ?? "0 B"} used of ${totalLabel}`
}

function formatCodevalancheDesktopLayers(gpuLayers: number | null, totalLayers: number | null): string | null {
  if (gpuLayers === null) return null
  if (totalLayers === null) return String(gpuLayers)
  return `${gpuLayers} of ${totalLayers}`
}

/**
 * Weights plus a flat allowance for context and runtime overhead. Deliberately
 * coarse and always shown as an estimate: a precise VRAM requirement cannot be
 * derived from a GGUF's size, and pretending otherwise would turn a guess into
 * an admission decision.
 */
function formatCodevalancheDesktopEstimatedFootprint(
  requiredBytes: number | typeof CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN,
): string | null {
  if (requiredBytes === CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN) return null
  const formatted = formatCodevalancheDesktopFingerprintBytes(requiredBytes)
  return formatted ? `≈ ${formatted}` : null
}

function missingHardwareJudgement(modelLabel: string): CodevalancheDesktopLocalModelHardwareJudgement {
  return {
    verdict: "unverified",
    reason: `Codevalanche's Rust hardware authority did not return an admission receipt for ${modelLabel}.`,
    requiredBytes: CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN,
  }
}
