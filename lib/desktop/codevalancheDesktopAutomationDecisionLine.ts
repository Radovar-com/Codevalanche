/** The line a run with a stop condition is asked to end with (`STOP_DECISION_PREFIX`, desktop/domains/automations/src/model.rs). */
const PREFIX = "CODEVALANCHE_AUTOMATION_DECISION "
/** How much of a line still arriving must match before it is held back. */
const PARTIAL_CHARS = "CODEVALANCHE_A".length

/**
 * An automation's answer as it is SHOWN: without its closing decision line,
 * which only the scheduler reads. The run history says the decision in words.
 * An answer that is nothing but that line stays as it is.
 */
export function hideCodevalancheAutomationDecisionLine(text: string, streaming = false): string {
  const body = text.trimEnd()
  const start = body.lastIndexOf("\n") + 1
  const line = body.slice(start)
  const arriving = streaming && line.length >= PARTIAL_CHARS && PREFIX.startsWith(line)
  if (!line.startsWith(PREFIX) && !arriving) return text
  return body.slice(0, start).trimEnd() || (streaming ? "" : text)
}
