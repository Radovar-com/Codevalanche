import { invokeLocalNativeTextModel } from "../localTextModelRuntime.ts"
import {
  resolveTextModelProviderId,
  type SupportedAiProvider,
} from "../textModelProviderIds.ts"
import { anthropicProvider } from "./anthropic.ts"
import { createProvider } from "./baseProvider.ts"
import { deepseekProvider } from "./deepseek.ts"
import { geminiProvider } from "./gemini.ts"
import { grokProvider } from "./grok.ts"
import { metaProvider } from "./meta.ts"
import { moonshotProvider } from "./moonshot.ts"
import { openAiProvider } from "./openai.ts"
import { compatibleCloudProvider } from "./compatibleCloud.ts"
import type { Provider } from "./Provider.ts"
import { invokeZaiTextModel } from "./zaiTextModelRuntime.ts"

// All three local provider families share one native invoker: the installed
// local runtime resolves the family from the model id prefix itself.
// Z.ai routes share one public invoker but not one credential seam: `zai:` uses
// metered BYOK, while `zai-plan:` delegates to the installed ZCode protocol and
// its ZCode-owned OAuth credential without exposing it to Codevalanche.
const PROVIDERS: Record<SupportedAiProvider, Provider> = {
  anthropic: anthropicProvider,
  // anthropic-cli is a NATIVE AGENT RUNTIME, not a loop text backend. Every
  // mode dispatches it to its own CLI process through the desktop protocol.
  // A loop invocation reaching this row is a routing bug upstream — it fails
  // loudly instead of imitating the agent with a text-only backend.
  "anthropic-cli": createProvider("anthropic-cli", () => {
    throw new Error(
      "anthropic-cli runs only through its native agent runtime; Codevalanche's model loop has no text backend for it",
    )
  }),
  gemini: geminiProvider,
  grok: grokProvider,
  openai: openAiProvider,
  // Moonshot bypasses createProvider on purpose: that helper adds generic retry
  // and JSON/tool fallbacks, and V1 authorizes none of them for this route.
  moonshot: moonshotProvider,
  // Meta bypasses createProvider for the same reason Moonshot does, and speaks
  // the same OpenAI-compatible chat-completions dialect through the same
  // shared `openAiStreaming.ts` reader.
  meta: metaProvider,
  // DeepSeek bypasses it for the same reason and speaks the same
  // OpenAI-compatible chat-completions dialect through the same shared
  // `openAiStreaming.ts` reader.
  deepseek: deepseekProvider,
  zai: createProvider("zai", invokeZaiTextModel),
  "zai-plan": createProvider("zai-plan", invokeZaiTextModel, { waitForAbortCleanup: true }),
  "creator-local": createProvider("creator-local", invokeLocalNativeTextModel),
  lmstudio: createProvider("lmstudio", invokeLocalNativeTextModel),
  "openai-compatible-local": createProvider("openai-compatible-local", invokeLocalNativeTextModel),
  "openai-compatible-cloud": compatibleCloudProvider,
}

export function getProvider(provider: SupportedAiProvider): Provider {
  return PROVIDERS[provider]
}

export function listProviders(): Provider[] {
  return Object.values(PROVIDERS)
}

export function resolveProviderIdForModel(modelId: string): SupportedAiProvider {
  return resolveTextModelProviderId(modelId)
}
