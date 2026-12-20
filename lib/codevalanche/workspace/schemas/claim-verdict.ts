import { z } from "zod"

const CodevalancheWorkspaceClaimVerdictSchema = z.enum([
  "verified",
  "unverified",
  "unknown",
  "failed",
  "partial",
])

export const CodevalancheWorkspaceClaimVerdictSummarySchema = z.object({
  verdict: CodevalancheWorkspaceClaimVerdictSchema,
  claims: z.array(z.object({
    id: z.string().min(1),
    verdict: z.enum(["verified", "unverified", "unknown", "failed"]),
    label: z.string().min(1),
    evidenceRefs: z.array(z.string().min(1)),
    note: z.string().nullable(),
  })),
  summary: z.string().min(1),
})
