import { z } from "zod"

const id = z.string().min(1).max(512).refine(value => value === value.trim())
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
/** Metadata only. A valid shape supplies neither execution authority nor human approval. */
const ProjectsInputMarkerSchema = z.object({
  v: z.literal(1), operationId: id, effectId: id, assignmentId: id, assignmentRevision: revision,
  controllerTerm: revision, recipientGeneration: revision, planHash: z.string().regex(/^[a-f0-9]{64}$/u),
  tenantId: id, principalId: id, projectId: id, sourceRunId: id, targetSnapshotRef: id, threadId: id,
}).strict()

export type CodevalancheProjectsInputMarker = z.infer<typeof ProjectsInputMarkerSchema>
export type CodevalancheProjectsInputMetadata = { projectsInput?: CodevalancheProjectsInputMarker }

export function parseCodevalancheProjectsInputMarker(value: unknown): CodevalancheProjectsInputMarker | null {
  try {
    const parsed = ProjectsInputMarkerSchema.safeParse(value)
    return parsed.success ? parsed.data : null
  } catch { return null }
}

export function normalizeCodevalancheProjectsInputMetadata(input: unknown): CodevalancheProjectsInputMetadata {
  const marker = input && typeof input === "object" && !Array.isArray(input)
    ? parseCodevalancheProjectsInputMarker((input as Record<string, unknown>).projectsInput) : null
  return marker ? { projectsInput: marker } : {}
}
