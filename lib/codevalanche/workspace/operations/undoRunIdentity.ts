/** The operation ids issued by typed tools and the two native run producers. */
export function isCodevalancheWorkspaceOperationForRun(runId: string, operationRunId: string): boolean {
  return operationRunId === runId
    || operationRunId === `external_${runId}`
    || operationRunId === `automation_external_${runId}`
}
