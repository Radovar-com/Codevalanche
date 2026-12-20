import type { TextModelUsage } from "./textModels.ts"

export const TEXT_MODEL_PARTIAL_OUTPUT_ERROR_CODE = "TEXT_MODEL_PARTIAL_OUTPUT"

export type TextModelPartialOutputErrorInput = {
  partialText: string
  usage: TextModelUsage | null
  aborted: boolean
  cause?: unknown
}

/**
 * A provider committed user-visible text and then failed to finish the stream.
 *
 * The message is intentionally stable and contains neither generated text nor
 * the upstream error. Besides keeping telemetry content-free, this makes a
 * non-aborted partial stream classify as `unknown`, which is conservatively
 * non-retryable and non-fallback. Aborted streams expose the standard abort
 * code and are likewise never retried.
 */
export class TextModelPartialOutputError extends Error {
  readonly code: typeof TEXT_MODEL_PARTIAL_OUTPUT_ERROR_CODE | "ABORT_ERR"
  readonly partialText: string
  readonly usage: TextModelUsage | null
  readonly aborted: boolean

  constructor(input: TextModelPartialOutputErrorInput) {
    if (input.partialText.length === 0) {
      throw new TypeError("TextModelPartialOutputError requires non-empty partialText.")
    }
    super(
      input.aborted
        ? "Text model stream was aborted after partial output."
        : "Text model stream ended after partial output.",
      input.cause === undefined ? undefined : { cause: input.cause },
    )
    this.name = "TextModelPartialOutputError"
    this.code = input.aborted ? "ABORT_ERR" : TEXT_MODEL_PARTIAL_OUTPUT_ERROR_CODE
    this.partialText = input.partialText
    this.usage = input.usage
    this.aborted = input.aborted
  }
}

export function isTextModelPartialOutputError(
  error: unknown,
): error is TextModelPartialOutputError {
  return error instanceof TextModelPartialOutputError
}
