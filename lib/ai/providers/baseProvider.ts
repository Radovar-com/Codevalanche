import { safeParseJsonObject, type JsonSchemaSpec } from "../jsonSchema.ts"
import {
  type TextModelInvocationOptions,
  type TextModelInvocationResult,
} from "../textModels.ts"
import type { Provider, ToolCall } from "./Provider.ts"
import { runNativeTextModelAttemptWithProviderContinuation } from "./providerContinuationScope.ts"
import {
  attachProviderResultToAttemptError,
  invokeWithRetry,
} from "./retryPolicy.ts"

export type NativeTextModelInvoker = (
  options: TextModelInvocationOptions,
) => Promise<TextModelInvocationResult>

export type ProviderNativeCapabilities = {
  countTokens?: (text: string, modelId: string) => Promise<number>
  /** A supervised native child must confirm cleanup before Stop is settled. */
  waitForAbortCleanup?: boolean
}

export function createProvider(
  id: Provider["id"],
  invokeNativeText: NativeTextModelInvoker,
  nativeCapabilities: ProviderNativeCapabilities = {},
): Provider {
  return {
    id,
    invokeText: (options) => {
      let outputCommitted = false
      const observedOptions = options.onTextDelta || options.onStructuredTextDelta
        ? {
            ...options,
            onTextDelta(delta: string) {
              if (!delta) return
              outputCommitted = true
              options.onTextDelta?.(delta)
            },
            onStructuredTextDelta(delta: string) {
              if (!delta) return
              outputCommitted = true
              options.onStructuredTextDelta?.(delta)
            },
          }
        : options
      return invokeWithRetry(
        () => runNativeTextModelAttemptWithProviderContinuation(
          id,
          observedOptions,
          "text",
          () => invokeNativeText(observedOptions),
        ),
        {
          signal: options.signal,
          waitForAbortCleanup: nativeCapabilities.waitForAbortCleanup,
          canRetry: () => !outputCommitted,
        },
      )
    },
    invokeJsonSchema: (options, schema) =>
      invokeJsonSchemaViaTextModel(id, { ...options, onTextDelta: undefined }, schema, invokeNativeText, nativeCapabilities.waitForAbortCleanup),
    invokeToolCalling: (options, _tools) => invokeToolCallingFallback(
      id,
      { ...options, onTextDelta: undefined, onStructuredTextDelta: undefined },
      invokeNativeText,
      nativeCapabilities.waitForAbortCleanup,
    ),
    countTokens: nativeCapabilities.countTokens ??
      (async (text) => estimateApproxTokenCount(text)),
  }
}

async function invokeJsonSchemaViaTextModel<T>(
  providerId: Provider["id"],
  options: TextModelInvocationOptions,
  schema: JsonSchemaSpec,
  invokeNativeText: NativeTextModelInvoker,
  waitForAbortCleanup = false,
): Promise<TextModelInvocationResult & { parsed: T }> {
  return invokeWithRetry(
    () => runNativeTextModelAttemptWithProviderContinuation(providerId, {
      ...options,
      responseFormat: "json",
      jsonSchema: schema,
    }, "json-schema", async () => {
      const result = await invokeNativeText({
        ...options,
        responseFormat: "json",
        jsonSchema: schema,
      })
      try {
        return {
          ...result,
          parsed: safeParseJsonObject(result.text) as T,
        }
      } catch (error) {
        attachProviderResultToAttemptError(error, result)
        throw error
      }
    }),
    { signal: options.signal, waitForAbortCleanup },
  )
}

async function invokeToolCallingFallback(
  providerId: Provider["id"],
  options: TextModelInvocationOptions,
  invokeNativeText: NativeTextModelInvoker,
  waitForAbortCleanup = false,
): Promise<TextModelInvocationResult & { toolCalls: ToolCall[] }> {
  const result = await invokeWithRetry(
    () => runNativeTextModelAttemptWithProviderContinuation(
      providerId,
      options,
      "tool-calling",
      () => invokeNativeText(options),
    ),
    { signal: options.signal, waitForAbortCleanup },
  )
  return {
    ...result,
    toolCalls: [],
  }
}

function estimateApproxTokenCount(text: string) {
  return Math.max(1, Math.ceil(text.length / 4))
}
