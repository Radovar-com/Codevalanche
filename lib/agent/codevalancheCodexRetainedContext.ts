const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null

/**
 * What one Codex request holds in the context: its own total, or its input and
 * output. Cached tokens are part of the input and reasoning is part of the
 * output, so neither is added again; without both counts it is not known.
 */
export function readCodexRetainedContextTokens(last: Record<string, unknown>): number | null {
  const total = count(last.totalTokens ?? last.total_tokens)
  if (total !== null) return total
  const input = count(last.inputTokens ?? last.input_tokens)
  const output = count(last.outputTokens ?? last.output_tokens)
  return input === null || output === null ? null : input + output
}
