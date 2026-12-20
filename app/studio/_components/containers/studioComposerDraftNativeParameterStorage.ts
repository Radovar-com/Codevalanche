import type { StudioChatPromptDraft } from "../../_state/studioReducer.ts"

export function normalizeStoredQueuedNativeParameterIntent(
  candidate: Partial<StudioChatPromptDraft>,
): { ok: true; value: Pick<StudioChatPromptDraft, "nativeParameter" | "nativeParameterBindingKey"> }
  | { ok: false } {
  const hasParameter = candidate.nativeParameter !== undefined
  const hasBindingKey = candidate.nativeParameterBindingKey !== undefined
  if (!hasParameter && !hasBindingKey) return { ok: true, value: {} }
  const parameter = candidate.nativeParameter
  if (
    !hasParameter
    || !hasBindingKey
    || typeof candidate.nativeParameterBindingKey !== "string"
    || candidate.nativeParameterBindingKey.length === 0
    || candidate.nativeParameterBindingKey.length > 700
    || !parameter
    || typeof parameter !== "object"
    || typeof parameter.name !== "string"
    || parameter.name.length === 0
    || parameter.name.length > 128
    || typeof parameter.value !== "string"
    || parameter.value.length === 0
    || parameter.value.length > 256
  ) return { ok: false }
  return {
    ok: true,
    value: {
      nativeParameter: { name: parameter.name, value: parameter.value },
      nativeParameterBindingKey: candidate.nativeParameterBindingKey,
    },
  }
}
