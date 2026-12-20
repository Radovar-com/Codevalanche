/** Wire schema shared by the disk writer, UI and engine reader. Null = Automatic. */
export type CodevalancheLocalAiModelBinding = {
  readonly modelId: string
  readonly artifactSha256: string
}
export type CodevalancheLocalAiSampling = {
  readonly temperature?: number
  readonly topK?: number
  readonly topP?: number
  readonly minP?: number
  readonly repeatPenalty?: number
}
export type CodevalancheLocalAiModelRuntimeSettings = {
  readonly contextTokens: number | null
  readonly keepInMemory: boolean | null
  readonly parallelRequests: number | null
  readonly sampling: CodevalancheLocalAiSampling | null
  /** Null preserves artifact/runtime recommendations; opt-out requires observed F16 support. */
  readonly kvCachePreference: "disable_quantization" | null
}
export type CodevalancheLocalAiModelRuntimeWrite = {
  readonly binding: CodevalancheLocalAiModelBinding
  readonly settings: Partial<CodevalancheLocalAiModelRuntimeSettings>
  /** Explicitly attribute the retained legacy context to this verified artifact. */
  readonly migrateLegacyContext?: boolean
  /**
   * W6 item 10: this model's cap on ONE answer, in tokens. Null = Automatic.
   * Stored beside `modelSettings` (`responseTokenCaps`), never inside it.
   */
  readonly responseTokenCap?: number | null
  /** Null = Automatic; consumed per answer, never a model-load parameter. */
  readonly thinking?: boolean | null
}
export type CodevalancheLocalAiModelRuntimeSettingsEntry = {
  readonly binding: CodevalancheLocalAiModelBinding
  readonly label: string
  readonly tag: string
  readonly settings: CodevalancheLocalAiModelRuntimeSettings
  readonly reason: string | null
  readonly plannedContextTokens: number | null
  readonly weightsBytes: number
  readonly agentContextWarning: string | null
  /** W6 item 10: the person's cap on one answer (null = Automatic). */
  readonly responseTokenCap?: number | null
  /** W6 item 10: what Automatic resolves to for the planned window (null when unknown). */
  readonly autoResponseTokenCap?: number | null
  readonly thinking?: boolean | null
}
export function codevalancheLocalAiAgentContextWarning(contextTokens: number | null): string | null {
  return contextTokens !== null && contextTokens < 32768
    ? "This model's planned window is below 32K tokens. Agent tasks may need frequent compaction."
    : null
}
export const CODEVALANCHE_LOCAL_AI_MODEL_SETTINGS_AUTO: CodevalancheLocalAiModelRuntimeSettings = {
  contextTokens: null, keepInMemory: null, parallelRequests: null, sampling: null, kvCachePreference: null,
}
export function codevalancheLocalAiModelSettingsKey(binding: CodevalancheLocalAiModelBinding): string {
  if (!binding || typeof binding.modelId !== "string" || !binding.modelId.trim()
    || binding.modelId.length > 512 || !/^[a-f0-9]{64}$/.test(binding.artifactSha256)) {
    throw new Error("Invalid model settings binding; an exact model ID and SHA-256 are required.")
  }
  return `${binding.modelId}@sha256:${binding.artifactSha256}`
}
export function validateCodevalancheLocalAiModelSettingsPatch(input: unknown): asserts input is Partial<CodevalancheLocalAiModelRuntimeSettings> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid model settings.")
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(CODEVALANCHE_LOCAL_AI_MODEL_SETTINGS_AUTO, key)) throw new Error(`Invalid model setting: ${key}.`)
    if (value === null) continue
    const valid = key === "contextTokens" ? typeof value === "number" && Number.isSafeInteger(value) && value >= 1024 && value <= 1048576
      : key === "parallelRequests" ? typeof value === "number" && Number.isSafeInteger(value) && value > 0
        : key === "keepInMemory" ? typeof value === "boolean"
          : key === "kvCachePreference" ? value === "disable_quantization"
            : validSampling(value)
    if (!valid) throw new Error(`Invalid model setting: ${key}.`)
  }
}
function validSampling(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length === 0) return false
  return Object.entries(input).every(([key, value]) => typeof value === "number" && Number.isFinite(value)
    && (key === "temperature" ? value >= 0
      : key === "topK" ? Number.isSafeInteger(value) && value >= 0
        : key === "topP" || key === "minP" ? value >= 0 && value <= 1
          : key === "repeatPenalty" && value > 0))
}

/** Shared by the real settings action and mounted transport tests. No defaulting or coercion. */
export function serializeCodevalancheLocalAiSettingsCommand(runtimeSettings: object): string {
  return JSON.stringify({ action: "set_runtime_settings", runtimeSettings })
}
