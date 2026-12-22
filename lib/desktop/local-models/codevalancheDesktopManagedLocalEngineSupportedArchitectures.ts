import channel from "../../../desktop/runtime-packs/llama-x64.v1.json" with { type: "json" }

// The native service also reads newer signed channel records. Legacy callers
// use the embedded inventory plus the original qualified catalog aliases.
export function isLocalModelCompanion(file: string): boolean {
  return /(?:^|[-_.])(dflash|mtp|mmproj|draft|lilicorr)(?:[-_.]|$)/i.test(file)
}
export const CODEVALANCHE_ENGINE_SUPPORTED_ARCHITECTURES: ReadonlySet<string> = new Set<string>([
  ...channel.architectures,
  "llama",
  "qwen2",
  "qwen3",
  "qwen3moe",
  // Qwen3.5 family, which Qwen3.8-27B ships as (`general.architecture: qwen35`
  // in its GGUF, `model_type: qwen3_5` upstream). The architecture table in
  // the qualified binary lists qwen35, and the admitted model passed through
  // that exact build.
  "qwen35",
  "gemma",
  "gemma2",
  "gemma3",
  "gemma4",
  "phi3",
  "deepseek",
  "deepseek2",
  "mistral",
  // Liquid's LFM2 MoE (attention + short-convolution hybrid), which
  // LFM2.5-24B-A2B ships as. b10453's architecture table names it
  // (`LLM_ARCH_LFM2MOE`, "lfm2moe") and loads it as a hybrid-memory model.
  "lfm2moe",
  // Qwen4 / Qwen3.8-Flash-Next (`general.architecture: qwen4exp`), added by
  // llama.cpp PR #27742 and first released in b10660. The Qwen4 GGUFs also
  // need the `qwen4` pre-tokenizer (PR #33626, first in b12969): b10660
  // refused them with "unknown pre-tokenizer type: 'qwen4'"; b12977 loads them.
  "qwen4exp",
])
