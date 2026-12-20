import { z } from "zod"
import { CodevalancheConnectionInstanceIdSchema } from "./codevalancheConnectionsContracts.ts"

const CodevalancheNativeSetupSourceSchema = z.enum(["codex-primary", "claude-primary", "kimi-primary", "zcode-primary", "gemini-primary"])
export type CodevalancheNativeSetupSource = z.infer<typeof CodevalancheNativeSetupSourceSchema>
const CodevalancheNativeSetupIntentSchema = z.enum(["login", "switch_account", "setup", "observe"])
const Uuid = z.string().uuid()
const Target = { flowId: Uuid, configuredConnectionId: CodevalancheConnectionInstanceIdSchema }
export const CodevalancheNativeSetupActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), requestId: Uuid, source: CodevalancheNativeSetupSourceSchema, intent: CodevalancheNativeSetupIntentSchema, configuredConnectionId: CodevalancheConnectionInstanceIdSchema.optional() }).strict(),
  z.object({ action: z.literal("cancel"), ...Target }).strict(),
  z.object({ action: z.literal("retry"), requestId: Uuid, ...Target }).strict(),
])
export type CodevalancheNativeSetupAction = z.infer<typeof CodevalancheNativeSetupActionSchema>
const CodevalancheNativeSetupErrorSchema = z.enum(["native_setup_request_invalid", "native_setup_not_found", "native_setup_request_conflict", "native_setup_unavailable", "native_setup_lineage_changed", "native_setup_launch_failed", "native_setup_readback_failed", "native_setup_stop_unconfirmed", "native_setup_owner_lost", "native_setup_previous_writer_unconfirmed", "native_setup_source_requires_repair", "native_setup_store_unavailable", "native_setup_busy"])
const CodevalancheNativeSetupObservationSchema = z.enum(["unknown", "credential_present", "authenticated", "api_key_configured", "enterprise_configured"])
const CodevalancheNativeSetupFlowSchema = z.object({
  flowId: Uuid, configuredConnectionId: CodevalancheConnectionInstanceIdSchema, source: CodevalancheNativeSetupSourceSchema,
  state: z.enum(["waiting", "pending", "observed", "cancelled", "failed"]), observation: CodevalancheNativeSetupObservationSchema,
  execution: z.enum(["existing_route", "sign_in_only", "unqualified"]), canCancel: z.boolean(),
  repair: z.enum(["zcode_setup", "google_api_setup"]).nullable(), error: CodevalancheNativeSetupErrorSchema.nullable(),
}).strict().superRefine((value, context) => {
  if ((value.source === "kimi-primary" && (value.execution !== "sign_in_only" || value.observation === "authenticated"))
    || (value.source === "gemini-primary" && (value.execution !== "unqualified" || value.observation === "authenticated" || value.observation === "credential_present"))
    || (value.source === "zcode-primary" && value.observation === "authenticated")) context.addIssue({ code: z.ZodIssueCode.custom, message: "native_setup_observation_incoherent" })
})
export type CodevalancheNativeSetupFlow = z.infer<typeof CodevalancheNativeSetupFlowSchema>
export const CodevalancheNativeSetupResultSchema = z.object({ ok: z.boolean(), setup: CodevalancheNativeSetupFlowSchema.nullable(), error: CodevalancheNativeSetupErrorSchema.nullable() }).strict()
export type CodevalancheNativeSetupResult = z.infer<typeof CodevalancheNativeSetupResultSchema>
