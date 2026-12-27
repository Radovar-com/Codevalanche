import { z } from "zod"
import type { UsageDefaultSource } from "../generated/contracts/workspace-routes/usage-limits.ts"
import { CodevalancheConnectionInstanceIdSchema } from "./codevalancheConnectionsContracts.ts"

/** Describes which source a telemetry read belongs to. It grants no authentication or execution. */
export const CodevalancheUsageDefaultSourceBindingSchema = z.object({
  configuredConnectionId: CodevalancheConnectionInstanceIdSchema,
  legacyConnectionId: z.string().regex(/^[a-f0-9]{32}$/u),
  authenticationGeneration: z.string().min(1).max(128),
  storedUsageBound: z.boolean(),
} satisfies Record<keyof UsageDefaultSource, z.ZodType>).strict()
