import { z } from "zod"
import { NativeSetupStatus, NativeSetupStatusView } from "../generated/contracts/native-setup-status.ts"
import { CodevalancheConnectionInstanceIdSchema } from "./codevalancheConnectionsContracts.ts"

const CodevalancheNativeSetupSourceSchema = NativeSetupStatusView.shape.source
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
const CodevalancheNativeSetupFlowSchema = NativeSetupStatusView.extend({
  flowId: Uuid, configuredConnectionId: CodevalancheConnectionInstanceIdSchema,
}).superRefine((value, context) => {
  if ((value.source === "kimi-primary" && (value.execution !== "sign_in_only" || value.observation === "authenticated"))
    || (value.source === "gemini-primary" && (value.execution !== "unqualified" || value.observation === "authenticated" || value.observation === "credential_present"))
    || (value.source === "zcode-primary" && value.observation === "authenticated")) context.addIssue({ code: z.ZodIssueCode.custom, message: "native_setup_observation_incoherent" })
})
export type CodevalancheNativeSetupFlow = z.infer<typeof CodevalancheNativeSetupFlowSchema>
export const CodevalancheNativeSetupResultSchema = NativeSetupStatus.extend({ setup: CodevalancheNativeSetupFlowSchema.nullable() })
export type CodevalancheNativeSetupResult = z.infer<typeof CodevalancheNativeSetupResultSchema>
