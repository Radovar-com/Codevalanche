import { z } from "zod"

// `spec` is a user-supplied text/Markdown specification document. It is written
// intent like a prompt, but it is a durable file rather than the current turn,
// so it needs its own kind: nothing else in this enum can carry a specification
// without misreporting either its authority (template/demo own layout and
// interaction) or its lifetime (prompt is the current turn).
export const SourceKindSchema = z.enum(["prompt", "spec", "image", "figma", "template", "demo"])
export type SourceKind = z.infer<typeof SourceKindSchema>

export const FidelityModeSchema = z.enum(["exact", "close", "inspired"])
export type FidelityMode = z.infer<typeof FidelityModeSchema>

export const IntakeModeSchema = z.enum([
  "prompt-only",
  "template-assisted",
  "visual-reference",
  "figma-grounded",
  "demo-replication",
  "mixed",
])
export type IntakeMode = z.infer<typeof IntakeModeSchema>

export const SourceAuthorityAxisSchema = z.enum([
  "visual",
  "layout",
  "interaction",
  "copy",
])
export type SourceAuthorityAxis = z.infer<typeof SourceAuthorityAxisSchema>

export const SourceAuthorityTargetSchema = z.enum([
  "source",
  "inferred",
  "none",
])

export const IntakeFacetKindSchema = z.enum([
  "device",
  "surface",
  "taskFamily",
  "interaction",
  "informationArchitecture",
  "risk",
  "fidelity",
  "sourceEvidence",
  "other",
])

export const FacetDerivationMethodSchema = z.enum([
  "semantic-extraction",
  "visual-extraction",
  "template-metadata",
  "demo-metadata",
  "user-selection",
  "system-default",
  "manual",
])

export const AuthorityConflictSeveritySchema = z.enum(["blocking", "warning", "info"])

export const SourceIdSchema = z.string().regex(
  /^src_[a-z0-9][a-z0-9_-]*$/,
  "Source IDs must be stable normalized IDs such as src_prompt.",
)

const NormalizedTokenSchema = z.string().regex(
  /^[a-z0-9][a-z0-9.-]*$/,
  "Facet values must be normalized lowercase tokens.",
)

export const SourceEvidenceContentSchema = z.object({
  text: z.string().min(1).max(10000).optional(),
  uri: z.string().min(1).optional(),
  filePath: z.string().min(1).optional(),
  externalId: z.string().min(1).optional(),
  summary: z.string().min(1).optional(),
}).strict()

export const SourceEvidenceSchema = z.object({
  id: SourceIdSchema,
  kind: SourceKindSchema,
  label: z.string().min(1).optional(),
  content: SourceEvidenceContentSchema.prefault({}),
  explicitSelection: z.boolean().prefault(false),
  evidenceRoles: z.array(z.enum(["intent", "visual", "layout", "interaction", "copy"]))
    .prefault([]),
  limitations: z.array(z.string().min(1)).prefault([]),
}).strict()
export type SourceEvidence = z.infer<typeof SourceEvidenceSchema>

export const SourceAuthorityRefSchema = z.object({
  target: SourceAuthorityTargetSchema,
  sourceId: SourceIdSchema.optional(),
  sourceKind: SourceKindSchema.optional(),
  confidence: z.number().min(0).max(1),
  reason: z.string().min(1),
  limitations: z.array(z.string().min(1)).prefault([]),
}).strict().superRefine((authority, context) => {
  if (authority.target === "source" && (!authority.sourceId || !authority.sourceKind)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Source authority references must include sourceId and sourceKind.",
    })
  }
  if (authority.target !== "source" && (authority.sourceId || authority.sourceKind)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Only source authority references may include sourceId or sourceKind.",
    })
  }
})
export type SourceAuthorityRef = z.infer<typeof SourceAuthorityRefSchema>

export const SourceAuthoritySchema = z.object({
  visualTruth: SourceAuthorityRefSchema,
  layoutTruth: SourceAuthorityRefSchema,
  interactionTruth: SourceAuthorityRefSchema,
  copyTruth: SourceAuthorityRefSchema,
}).strict()
export type SourceAuthority = z.infer<typeof SourceAuthoritySchema>

export const SourceConfidenceSchema = z.object({
  sourceId: SourceIdSchema,
  confidence: z.number().min(0).max(1),
  reason: z.string().min(1),
  limitations: z.array(z.string().min(1)).prefault([]),
}).strict()
export type SourceConfidence = z.infer<typeof SourceConfidenceSchema>

export const IntakeFacetSchema = z.object({
  kind: IntakeFacetKindSchema,
  value: NormalizedTokenSchema,
}).strict()

export const ExtractedFacetWithProvenanceSchema = z.object({
  id: z.string().min(1),
  facet: IntakeFacetSchema,
  sourceId: SourceIdSchema,
  confidence: z.number().min(0).max(1),
  evidence: z.string().min(1),
  derivationMethod: FacetDerivationMethodSchema,
}).strict()
export type ExtractedFacetWithProvenance = z.infer<
  typeof ExtractedFacetWithProvenanceSchema
>

export const AuthorityConflictSchema = z.object({
  id: z.string().min(1),
  axis: SourceAuthorityAxisSchema,
  sourceIds: z.array(SourceIdSchema).min(2),
  severity: AuthorityConflictSeveritySchema,
  description: z.string().min(1),
  requiresClarification: z.boolean(),
  resolution: z.enum(["unresolved", "clarified", "assumed", "downgraded"]).prefault("unresolved"),
}).strict()
export type AuthorityConflict = z.infer<typeof AuthorityConflictSchema>

export const IntakeDecisionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  axis: SourceAuthorityAxisSchema.optional(),
  sourceIds: z.array(SourceIdSchema).prefault([]),
  materialToImplementation: z.boolean(),
}).strict()
export type IntakeDecision = z.infer<typeof IntakeDecisionSchema>

export const IntakeProvenanceSchema = z.object({
  normalizerVersion: z.string().min(1),
  createdAt: z.string().datetime(),
  sourceIds: z.array(SourceIdSchema),
  notes: z.array(z.string().min(1)).prefault([]),
}).strict()

export const IntakeClarificationSeveritySchema = z.enum(["blocking", "non-blocking"])

export const IntakeClarificationSourceSchema = z.object({
  sourceId: SourceIdSchema,
  kind: SourceKindSchema,
  label: z.string().min(1).optional(),
}).strict()

export const IntakeClarificationCandidateSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  rationale: z.string().min(1),
  severity: IntakeClarificationSeveritySchema,
  axis: SourceAuthorityAxisSchema.optional(),
  sourceIds: z.array(SourceIdSchema),
  sources: z.array(IntakeClarificationSourceSchema),
}).strict()
export type IntakeClarificationCandidate = z.infer<typeof IntakeClarificationCandidateSchema>

export const ProjectIntakeSchema = z.object({
  id: z.string().min(1),
  sources: z.array(SourceEvidenceSchema).min(1),
  primarySource: SourceIdSchema,
  sourceAuthority: SourceAuthoritySchema,
  fidelityMode: FidelityModeSchema,
  intakeMode: IntakeModeSchema,
  extractedFacets: z.array(ExtractedFacetWithProvenanceSchema),
  sourceConfidence: z.record(SourceIdSchema, SourceConfidenceSchema),
  authorityConflicts: z.array(AuthorityConflictSchema),
  unresolvedDecisions: z.array(IntakeDecisionSchema),
  clarificationCandidates: z.array(IntakeClarificationCandidateSchema),
  provenance: IntakeProvenanceSchema,
}).strict().superRefine((intake, context) => {
  const sourceIds = new Set(intake.sources.map((source) => source.id))
  if (!sourceIds.has(intake.primarySource)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["primarySource"],
      message: "primarySource must reference one of the intake sources.",
    })
  }

  for (const [sourceId, confidence] of Object.entries(intake.sourceConfidence)) {
    if (!sourceIds.has(sourceId) || confidence.sourceId !== sourceId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sourceConfidence", sourceId],
        message: "sourceConfidence entries must match intake source IDs.",
      })
    }
  }

  for (const authority of Object.values(intake.sourceAuthority)) {
    if (authority.target === "source" && authority.sourceId && !sourceIds.has(authority.sourceId)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sourceAuthority"],
        message: `sourceAuthority references unknown source ${authority.sourceId}.`,
      })
    }
  }

  for (const facet of intake.extractedFacets) {
    if (!sourceIds.has(facet.sourceId)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["extractedFacets"],
        message: `Extracted facet ${facet.id} references unknown source ${facet.sourceId}.`,
      })
    }
  }
})
export type ProjectIntake = z.infer<typeof ProjectIntakeSchema>

export const ProjectIntakeReferenceSchema = z.object({
  intakeId: z.string().min(1),
  intakeMode: IntakeModeSchema,
  primarySource: SourceIdSchema,
  sourceIds: z.array(SourceIdSchema),
  sourceAuthority: SourceAuthoritySchema,
  fidelityMode: FidelityModeSchema,
  authorityConflictIds: z.array(z.string().min(1)),
  unresolvedDecisionIds: z.array(z.string().min(1)),
  clarificationCandidates: z.array(IntakeClarificationCandidateSchema),
  normalizerVersion: z.string().min(1),
}).strict()
export type ProjectIntakeReference = z.infer<typeof ProjectIntakeReferenceSchema>
