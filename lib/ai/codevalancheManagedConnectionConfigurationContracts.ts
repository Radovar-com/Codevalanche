import { z } from "zod"
import { CodevalancheConnectionInstanceIdSchema } from "./codevalancheConnectionsContracts.ts"

const Revision = z.number().int().nonnegative().safe()
const Patch = z.object({ label: z.string().max(256).optional(), enabledForNewRuns: z.boolean().optional() }).strict().refine(value => Object.keys(value).length > 0)
export const CodevalancheManagedConnectionConfigurationActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("configure_local"), slot: z.enum(["creator-local", "lmstudio", "openai-compatible-local"]), requestId: z.string().uuid(), label: z.string().max(256).optional() }).strict(),
  z.object({ action: z.literal("patch"), connectionId: CodevalancheConnectionInstanceIdSchema, expectedRevision: Revision, patch: Patch }).strict(),
  z.object({ action: z.literal("delete"), connectionId: CodevalancheConnectionInstanceIdSchema, expectedRevision: Revision }).strict(),
])
export type CodevalancheManagedConnectionConfigurationAction = z.infer<typeof CodevalancheManagedConnectionConfigurationActionSchema>
export const CodevalancheManagedConnectionConfigurationResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), configuredConnectionId: CodevalancheConnectionInstanceIdSchema,
    managedConfiguration: z.object({ revision: Revision, enabledForNewRuns: z.boolean() }).strict(), detached: z.boolean(), error: z.null() }).strict(),
  z.object({ ok: z.literal(false), configuredConnectionId: z.null(), managedConfiguration: z.null(), detached: z.null(),
    error: z.string().regex(/^managed_configuration_[a-z_]+$/u) }).strict(),
])
