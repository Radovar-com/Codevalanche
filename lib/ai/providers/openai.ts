import { createProvider } from "./baseProvider.ts"
import { invokeOpenAiNativeTextModel } from "./nativeTextModels.ts"

export const openAiProvider = createProvider("openai", invokeOpenAiNativeTextModel)
