// The pinned llama.cpp b12977 runtime can load these
// model architectures. A GGUF downloads fine regardless, but it can only be
// loaded and run locally if its architecture is in this set — so we gate
// "available to download" on runnability to avoid multi-GB dead-end downloads.
// This set describes THE ENGINE BUILD and is the only thing to touch when the
// bundled runtime is upgraded. Which architecture a MODEL needs lives
// in the local catalog (`architecture` field) — adding a future model is
// catalog data only, never an engine refactor.
export const CODEVALANCHE_ENGINE_SUPPORTED_ARCHITECTURES: ReadonlySet<string> = new Set<string>([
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
