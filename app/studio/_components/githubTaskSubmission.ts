/** Keep transport safety markers out of the visible user message. */
export function buildGithubTaskSubmission(message: string, context?: string): { body: string; displayBody: string } {
  return { body: context ? `${message}\n\n${context}` : message, displayBody: message }
}
