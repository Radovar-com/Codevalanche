import { createProvider } from "./baseProvider.ts"
import {
  countGeminiTokens,
  invokeGeminiNativeTextModel,
} from "./nativeTextModels.ts"

export const geminiProvider = createProvider("gemini", invokeGeminiNativeTextModel, {
  countTokens: countGeminiTokens,
})
