import { z } from "zod"

import { CODEVALANCHE_HARNESS_IDS } from "../../ai/codevalancheHarnessIds.ts"
import { CODEVALANCHE_PROVIDER_DRIVER_IDS } from "../../ai/providerIdentity.ts"
import type { CodevalancheConnectionId, CodevalancheModelChoice } from "../../ai/codevalancheProviderContracts.ts"
import { decodeCodevalancheAgentDefaultChoice } from "../../ai/codevalancheAgentDefaultChoiceCodec.ts"

/** Wire schema for the descriptive connection/model binding. Grants nothing. */
export const CodevalancheModelChoiceSchema = z.object({
  connectionId: z.string().min(1).max(128).transform((value) => value as CodevalancheConnectionId),
  driverId: z.enum(CODEVALANCHE_PROVIDER_DRIVER_IDS),
  modelId: z.string().min(1).max(256),
  // Exact harness selection (closed vocabulary; absent = legacy driver-derived
  // routing). The runtime validates selectability — the schema only names it.
  harnessId: z.enum(CODEVALANCHE_HARNESS_IDS).optional(),
  harnessConnectionId: z.string().min(1).max(128)
    .transform((value) => value as CodevalancheConnectionId).optional(),
  options: z.record(z.string(), z.unknown().optional()).optional(),
} satisfies { [K in keyof CodevalancheModelChoice]-?: z.ZodType<CodevalancheModelChoice[K]> }).strict()

/** Model-less native intent. Parsing metadata alone grants no execution. */
export const CodevalancheAgentDefaultChoiceSchema = z.unknown().transform((value, context) => {
  const choice = decodeCodevalancheAgentDefaultChoice(value)
  if (choice) return choice
  context.addIssue({ code: z.ZodIssueCode.custom, message: "invalid_model_choice" })
  return z.NEVER
})

/** Additive schema: legacy consumers keep the original exact-only contract. */
export const CodevalancheRunModelChoiceSchema = z.union([
  CodevalancheAgentDefaultChoiceSchema,
  CodevalancheModelChoiceSchema,
])
