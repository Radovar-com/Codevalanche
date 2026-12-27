import { z } from "zod"
import { AuthObservationAnswered, AuthObservationRefused } from "../generated/contracts/auth-observation-status.ts"
import { CodevalancheConnectionInstanceIdSchema } from "./codevalancheConnectionsContracts.ts"
import { CodevalancheConfiguredConnectionVerificationSchema } from "./codevalancheConfiguredConnections.ts"

export const CodevalancheConfiguredAuthenticationResultSchema = z.discriminatedUnion("ok", [
  AuthObservationAnswered.extend({ connectionId: CodevalancheConnectionInstanceIdSchema,
    verification: CodevalancheConfiguredConnectionVerificationSchema.nullable() }),
  AuthObservationRefused.extend({ connectionId: CodevalancheConnectionInstanceIdSchema.nullable() }),
]).refine(value => !value.ok || (value.authentication === "deferred" ? value.verification === null
  : value.verification?.receipt.facet === "authentication" && value.verification.receipt.state === value.authentication))
