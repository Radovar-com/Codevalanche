import { z } from "zod"
import { CODEVALANCHE_CONNECTION_INSTANCE_ID_PATTERN } from "./codevalancheConnectionIdentity.ts"

const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u)
const connection = z.string().regex(CODEVALANCHE_CONNECTION_INSTANCE_ID_PATTERN)
const targetShape = { flowId: uuid, configuredConnectionId: connection }
export const CodevalancheConnectionLoginActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), requestId: uuid, harnessId: z.enum(["codex", "claude-code"]), configuredConnectionId: connection.optional(), alias: z.string().trim().min(1).max(64).regex(/^[^\p{Cc}]+$/u).optional() }).strict(),
  z.object({ action: z.literal("cancel"), ...targetShape }).strict(),
  z.object({ action: z.literal("retry"), requestId: uuid, ...targetShape }).strict(),
])
export type CodevalancheConnectionLoginAction = z.infer<typeof CodevalancheConnectionLoginActionSchema>
type CodevalancheConnectionLoginHarnessId = "codex" | "claude-code"
type CodevalancheConnectionLoginState = "waiting" | "completed" | "cancelled" | "failed" | "pending"
const CODEVALANCHE_CONNECTION_LOGIN_ERRORS = [
  "connection_login_request_invalid", "connection_login_not_found", "connection_login_request_conflict",
  "connection_login_profile_unavailable", "connection_login_profile_changed", "connection_login_owner_lost",
  "connection_login_launch_failed", "connection_login_readback_failed", "connection_login_stop_unconfirmed",
  "connection_login_already_completed", "connection_login_store_unavailable", "connection_login_busy",
] as const
type CodevalancheConnectionLoginError = typeof CODEVALANCHE_CONNECTION_LOGIN_ERRORS[number]
export type CodevalancheConnectionLoginBinding = Readonly<{ configuredConnectionId: string; profileId: string; harnessId: CodevalancheConnectionLoginHarnessId }>
export type CodevalancheConnectionLoginFlow = CodevalancheConnectionLoginBinding & Readonly<{
  flowId: string; state: CodevalancheConnectionLoginState; canCancel: boolean; error: CodevalancheConnectionLoginError | null
}>
export type CodevalancheConnectionLoginResult = Readonly<{ ok: boolean; flow: CodevalancheConnectionLoginFlow | null; error: CodevalancheConnectionLoginError | null }>
const ErrorCode = z.enum(CODEVALANCHE_CONNECTION_LOGIN_ERRORS)
export const CodevalancheConnectionLoginResultSchema = z.object({
  ok: z.boolean(), error: ErrorCode.nullable(),
  flow: z.object({ flowId: uuid, configuredConnectionId: connection, profileId: z.string().regex(/^acct_[a-f0-9]{8}$/u),
    harnessId: z.enum(["codex", "claude-code"]), state: z.enum(["waiting", "completed", "cancelled", "failed", "pending"]),
    canCancel: z.boolean(), error: ErrorCode.nullable() }).strict().nullable(),
}).strict()
