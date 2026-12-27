import { z } from "zod"
import { ConnectionLoginStatus, ConnectionLoginStatusView } from "../generated/contracts/connection-login-status.ts"
import { CODEVALANCHE_CONNECTION_INSTANCE_ID_PATTERN } from "./codevalancheConnectionIdentity.ts"

const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u)
const connection = z.string().regex(CODEVALANCHE_CONNECTION_INSTANCE_ID_PATTERN)
const targetShape = { flowId: uuid, configuredConnectionId: connection }
export const CodevalancheConnectionLoginActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), requestId: uuid, harnessId: ConnectionLoginStatusView.shape.harnessId, configuredConnectionId: connection.optional(), alias: z.string().trim().min(1).max(64).regex(/^[^\p{Cc}]+$/u).optional() }).strict(),
  z.object({ action: z.literal("cancel"), ...targetShape }).strict(),
  z.object({ action: z.literal("retry"), requestId: uuid, ...targetShape }).strict(),
])
export type CodevalancheConnectionLoginAction = z.infer<typeof CodevalancheConnectionLoginActionSchema>
const LoginFlow = ConnectionLoginStatusView.extend({
  flowId: uuid, configuredConnectionId: connection, profileId: z.string().regex(/^acct_[a-f0-9]{8}$/u),
})
export type CodevalancheConnectionLoginFlow = Readonly<z.infer<typeof LoginFlow>>
export const CodevalancheConnectionLoginResultSchema = ConnectionLoginStatus.extend({ flow: LoginFlow.nullable() })
