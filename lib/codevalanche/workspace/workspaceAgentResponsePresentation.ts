export type CodevalancheAgentRunResponsePresentationInput = {
  summary: string
  status: "completed" | "completed_with_warnings" | "failed"
}

/**
 * The run summary is the mode runtime's user-facing answer. Verification,
 * changed paths, duration, and other receipts are rendered by dedicated UI
 * surfaces and must not be repeated as a synthetic chat-answer template.
 */
export function formatCodevalancheAgentRunResponseBody(
  run: CodevalancheAgentRunResponsePresentationInput,
) {
  return run.summary.trim() || (run.status === "failed"
    ? "I couldn't complete this request. Please retry or pick another model."
    : "No answer was produced.")
}
