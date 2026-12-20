import { createProvider } from "./baseProvider.ts"
import { invokeAnthropicNativeTextModel } from "./nativeTextModels.ts"

export const anthropicProvider = createProvider("anthropic", invokeAnthropicNativeTextModel)
