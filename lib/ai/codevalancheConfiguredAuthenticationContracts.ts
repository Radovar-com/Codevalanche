import { z } from "zod"
import { CodevalancheConnectionInstanceIdSchema } from "./codevalancheConnectionsContracts.ts"
import { CodevalancheConfiguredConnectionVerificationSchema } from "./codevalancheConfiguredConnections.ts"
const ErrorCode = z.enum(["configured_authentication_request_invalid", "configured_authentication_connection_not_found",
  "configured_authentication_unsupported", "configured_authentication_context_changed", "configured_authentication_unavailable"])
export const CodevalancheConfiguredAuthenticationResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), connectionId: CodevalancheConnectionInstanceIdSchema,
    authentication: z.enum(["verified", "failed", "inconclusive", "deferred"]),
    verification: CodevalancheConfiguredConnectionVerificationSchema.nullable(), error: z.null() }).strict(),
  z.object({ ok: z.literal(false), connectionId: CodevalancheConnectionInstanceIdSchema.nullable(),
    authentication: z.literal("unavailable"), verification: z.null(), error: ErrorCode }).strict(),
]).refine(value => !value.ok || (value.authentication === "deferred" ? value.verification === null
  : value.verification?.receipt.facet === "authentication" && value.verification.receipt.state === value.authentication))
