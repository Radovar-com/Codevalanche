import { createHash } from "node:crypto"

export type LocalPerformanceSettings = {
  contextPerSlot: number
  hostProcessSlots: number
  gpuLayers: number
  cpuExpertLayers: number
  flashAttention: "auto" | "on" | "off"
  kvType: "f16" | "q8_0" | "q4_0"
  batch: number
  microBatch: number
  threads: number
  batchThreads: number
  cacheRamMiB: number
  cachePrompt: boolean
  cacheReuseMinTokens: number
  cacheIdleSlots: boolean
  auxiliaryDedicatedProcess: boolean
}
export type LocalPerformanceFacts = {
  artifactSha256: string
  runtimeDescriptorSha256: string
  deviceFingerprint: string
  blockCount: number
  expertCount: number | null
  weightsBytes: number
  logicalCpuCount: number
  selectedBackend: string
  hasGpu: boolean
  supportedFlags: readonly string[]
  supportedKvTypes: readonly LocalPerformanceSettings["kvType"][]
}
export type LocalPerformanceCandidate = {
  id: string
  kind: "baseline" | "moe_cpu_experts" | "flash_attention" | "kv_cache" | "prompt_cache" | "auxiliary_slot" | "batch" | "threads"
  factsIdentity: { artifactSha256: string; runtimeDescriptorSha256: string; deviceFingerprint: string; backend: string }
  settings: LocalPerformanceSettings
  llamaArgv: readonly string[]
  hostProcessSlots: number
  requestPolicy: { stablePrefixCache: boolean; auxiliaryRouting: "shared" | "explicit-purpose-only" }
  additionalWeightResidencyBytes: number
  requiredChecks: readonly string[]
  diagnosticOnly: true
  productionLaunchAuthorized: false
}

const integer = (value: number, minimum = 0) => Number.isSafeInteger(value) && value >= minimum
const sha256 = (value: string) => /^[a-f0-9]{64}$/.test(value)
const SETTINGS_FIELDS: readonly (keyof LocalPerformanceSettings)[] = ["contextPerSlot", "hostProcessSlots", "gpuLayers", "cpuExpertLayers", "flashAttention", "kvType", "batch", "microBatch", "threads", "batchThreads", "cacheRamMiB", "cachePrompt", "cacheReuseMinTokens", "cacheIdleSlots", "auxiliaryDedicatedProcess"]

function validate(facts: LocalPerformanceFacts, settings: LocalPerformanceSettings) {
  if (Object.keys(settings).some(key => !SETTINGS_FIELDS.includes(key as keyof LocalPerformanceSettings))) throw new Error("performance_unknown_execution_setting")
  if (!sha256(facts.artifactSha256) || !sha256(facts.runtimeDescriptorSha256) || !facts.deviceFingerprint) throw new Error("performance_facts_identity_missing")
  if (typeof facts.hasGpu !== "boolean" || typeof facts.selectedBackend !== "string" || !facts.selectedBackend || !Array.isArray(facts.supportedFlags) || !Array.isArray(facts.supportedKvTypes)) throw new Error("performance_runtime_capabilities_invalid")
  if (!integer(facts.blockCount, 1) || !integer(facts.logicalCpuCount, 1) || !integer(facts.weightsBytes, 1) || (facts.expertCount !== null && !integer(facts.expertCount))) throw new Error("performance_model_facts_invalid")
  if (!integer(settings.contextPerSlot, 1) || !integer(settings.hostProcessSlots, 1) || !integer(settings.gpuLayers) || settings.gpuLayers > facts.blockCount + 1 || !integer(settings.cpuExpertLayers) || settings.cpuExpertLayers > facts.blockCount) throw new Error("performance_placement_invalid")
  if (!integer(settings.batch, 1) || !integer(settings.microBatch, 1) || settings.microBatch > settings.batch || !integer(settings.threads, 1) || !integer(settings.batchThreads, 1) || !integer(settings.cacheRamMiB) || !integer(settings.cacheReuseMinTokens)) throw new Error("performance_execution_settings_invalid")
  if (!facts.supportedKvTypes.includes(settings.kvType)) throw new Error("performance_kv_type_unsupported")
  if (!["auto", "on", "off"].includes(settings.flashAttention) || typeof settings.cachePrompt !== "boolean" || typeof settings.cacheIdleSlots !== "boolean" || typeof settings.auxiliaryDedicatedProcess !== "boolean") throw new Error("performance_execution_settings_invalid")
  if (!facts.hasGpu && settings.gpuLayers !== 0) throw new Error("performance_gpu_missing")
}

/** Diagnostic recipes for the measured comparison, never executable admission. */
export function buildLocalPerformanceCandidates(facts: LocalPerformanceFacts, baseline: LocalPerformanceSettings): LocalPerformanceCandidate[] {
  validate(facts, baseline)
  const supported = new Set(facts.supportedFlags)
  if (!["--ctx-size", "--parallel", "--n-gpu-layers"].every(flag => supported.has(flag))) throw new Error("performance_baseline_dialect_unsupported")
  const result: LocalPerformanceCandidate[] = []
  const seen = new Set<string>()
  const add = (kind: LocalPerformanceCandidate["kind"], changes: Partial<LocalPerformanceSettings>, extraChecks: readonly string[] = []) => {
    const settings = { ...baseline, ...changes }
    validate(facts, settings)
    const serialized = JSON.stringify(settings)
    if (seen.has(serialized)) return
    seen.add(serialized)
    // Host owns process concurrency. Each process keeps one whole-context slot;
    // adding an auxiliary process never silently halves the main context.
    const argv = ["--ctx-size", String(settings.contextPerSlot), "--parallel", "1", "--n-gpu-layers", String(settings.gpuLayers)]
    const optional: Array<[string, string, boolean]> = [
      ["--n-cpu-moe", String(settings.cpuExpertLayers), settings.cpuExpertLayers > 0],
      ["--flash-attn", settings.flashAttention, true],
      ["--cache-type-k", settings.kvType, true],
      ["--cache-type-v", settings.kvType, true],
      ["--batch-size", String(settings.batch), true],
      ["--ubatch-size", String(settings.microBatch), true],
      ["--threads", String(settings.threads), true],
      ["--threads-batch", String(settings.batchThreads), true],
      ["--cache-ram", String(settings.cacheRamMiB), true],
      ["--cache-reuse", String(settings.cacheReuseMinTokens), true],
    ]
    for (const [flag, value, required] of optional) {
      if (!required) continue
      if (!supported.has(flag)) throw new Error(`performance_flag_unsupported:${flag}`)
      argv.push(flag, value)
    }
    if (!supported.has("--fit")) throw new Error("performance_flag_unsupported:--fit")
    argv.push("--fit", "off")
    for (const flag of [settings.cachePrompt ? "--cache-prompt" : "--no-cache-prompt", settings.cacheIdleSlots ? "--cache-idle-slots" : "--no-cache-idle-slots"]) {
      if (!supported.has(flag)) throw new Error(`performance_flag_unsupported:${flag}`)
      argv.push(flag)
    }
    const factsIdentity = { artifactSha256: facts.artifactSha256, runtimeDescriptorSha256: facts.runtimeDescriptorSha256, deviceFingerprint: facts.deviceFingerprint, backend: facts.selectedBackend }
    const extraProcesses = Math.max(0, settings.hostProcessSlots - baseline.hostProcessSlots)
    const additionalWeightResidencyBytes = extraProcesses * facts.weightsBytes
    if (!Number.isSafeInteger(additionalWeightResidencyBytes)) throw new Error("performance_memory_overflow")
    result.push({
      id: createHash("sha256").update(JSON.stringify({ factsIdentity, settings })).digest("hex"), kind, factsIdentity, settings, llamaArgv: argv,
      hostProcessSlots: settings.hostProcessSlots,
      requestPolicy: { stablePrefixCache: settings.cachePrompt, auxiliaryRouting: settings.auxiliaryDedicatedProcess ? "explicit-purpose-only" : "shared" },
      additionalWeightResidencyBytes,
      requiredChecks: ["fresh_complete_memory_admission", "runtime_projection_qualification", "same_tasks_correctness", "paired_cold_and_warm_measurements", ...extraChecks],
      diagnosticOnly: true, productionLaunchAuthorized: false,
    })
  }
  add("baseline", {})
  if (facts.hasGpu && facts.expertCount !== null && facts.expertCount > 1 && supported.has("--n-cpu-moe")) {
    for (const layers of new Set([Math.max(1, Math.floor(facts.blockCount / 4)), Math.max(1, Math.floor(facts.blockCount / 2)), facts.blockCount])) add("moe_cpu_experts", { cpuExpertLayers: layers }, ["expert_bank_and_transfer_costs"])
  }
  if (supported.has("--flash-attn")) {
    for (const mode of ["on", "off"] as const) add("flash_attention", { flashAttention: mode }, [`backend_probe:${facts.selectedBackend}`])
  }
  if (supported.has("--cache-type-k") && supported.has("--cache-type-v") && supported.has("--flash-attn")) {
    for (const kvType of facts.supportedKvTypes) {
      if (kvType === "f16") continue
      add("kv_cache", { kvType, flashAttention: "on" }, ["quantized_kv_quality", "backend_flash_attention"])
    }
  }
  if (["--cache-prompt", "--cache-ram", "--cache-reuse", "--cache-idle-slots", "--no-cache-idle-slots"].every(flag => supported.has(flag))) {
    // Explicit comparison candidates, not a machine-memory guess or a new default.
    for (const cacheRamMiB of [512, 2048]) add("prompt_cache", { cachePrompt: true, cacheRamMiB, cacheIdleSlots: true, cacheReuseMinTokens: 0 }, ["cache_memory_charge", "stable_prefix_hit_count"])
  }
  add("auxiliary_slot", { hostProcessSlots: baseline.hostProcessSlots + 1, auxiliaryDedicatedProcess: true }, ["explicit_auxiliary_purpose", "host_pool_routing", "additional_model_and_kv_residency"])
  if (supported.has("--batch-size") && supported.has("--ubatch-size")) {
    for (const batch of new Set([Math.max(1, Math.floor(baseline.batch / 2)), Math.min(2048, baseline.batch * 2)])) add("batch", { batch, microBatch: Math.min(batch, baseline.microBatch) }, ["graph_scratch_charge"])
  }
  if (supported.has("--threads") && supported.has("--threads-batch")) {
    for (const threads of new Set([Math.max(1, Math.floor(facts.logicalCpuCount / 2)), facts.logicalCpuCount])) add("threads", { threads, batchThreads: facts.logicalCpuCount })
  }
  return result
}
