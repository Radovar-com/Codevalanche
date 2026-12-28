/** Metadata only. A valid shape supplies neither execution authority nor human approval. */
type CodevalancheProjectsInputMarker = {
  v: 1
  operationId: string
  effectId: string
  assignmentId: string
  assignmentRevision: number
  controllerTerm: number
  recipientGeneration: number
  planHash: string
  tenantId: string
  principalId: string
  projectId: string
  sourceRunId: string
  targetSnapshotRef: string
  threadId: string
}
export type CodevalancheProjectsInputMetadata = { projectsInput?: CodevalancheProjectsInputMarker }
