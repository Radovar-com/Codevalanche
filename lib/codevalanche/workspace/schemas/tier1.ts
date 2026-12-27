import { z } from "zod"

export const CodevalancheWorkspaceTier1SummarySchema = z.object({
  componentCount: z.number().int().nonnegative(),
  dataContractCount: z.number().int().nonnegative(),
  validationRuleCount: z.number().int().nonnegative(),
  routeCount: z.number().int().nonnegative(),
  transitionCount: z.number().int().nonnegative(),
  contentEntryCount: z.number().int().nonnegative(),
  interactionCount: z.number().int().nonnegative(),
  warnings: z.array(z.string().min(1)),
})

export type CodevalancheWorkspaceTier1Summary = z.infer<typeof CodevalancheWorkspaceTier1SummarySchema>
