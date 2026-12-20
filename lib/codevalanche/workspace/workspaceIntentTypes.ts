import { z } from "zod"

const CodevalancheSemanticFacetSchema = z.object({
  kind: z.enum([
    "device",
    "surface",
    "taskFamily",
    "interaction",
    "informationArchitecture",
    "risk",
    "fidelity",
    "sourceEvidence",
    "other",
  ]),
  value: z.string().regex(/^[a-z0-9][a-z0-9.-]*$/),
  source: z.enum(["semantic-extraction", "visual-evidence", "workspace-context", "user-selection", "fixture"]).optional(),
  confidence: z.number().min(0).max(1).optional(),
}).strict()

export const IntentProfileSchema = z.object({
  mode: z.enum(["evaluate", "plan", "write", "chat"]),
  operationType: z.enum(["create", "modify", "fix", "refactor", "handoff"]),
  scope: z.object({
    files: z.array(z.string().min(1)),
    surfaces: z.array(z.string().min(1)),
    complexity: z.number().min(0).max(100),
  }),
  detectedLanguages: z.array(z.string().min(1)).prefault([]),
  primaryLocale: z.string().min(1).nullable().prefault(null),
  localeConfidence: z.number().min(0).max(1).prefault(0),
  confidence: z.number().min(0).max(1),
  ambiguity: z.number().min(0).max(1),
  riskLevel: z.enum(["low", "medium", "high"]),
  needsClarification: z.boolean(),
  workspaceEvidenceRequired: z.boolean().optional(),
  semanticFacets: z.array(CodevalancheSemanticFacetSchema).optional(),
  coherenceWarnings: z.array(z.string().min(1)),
  routing: z.object({
    source: z.enum(["structural", "llm", "fallback"]),
    decisiveSignals: z.array(z.string().min(1)),
  }),
})
