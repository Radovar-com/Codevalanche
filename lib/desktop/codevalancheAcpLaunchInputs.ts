import { z } from "zod"
import { secretShapeSource } from "../codevalanche/redaction/secretShapes.ts"

// Literal argv is still persisted and visible to the OS. Credentials belong
// in the existing connection binding, never these public launch inputs.
const credentialFlag = /^--(?:api[-_]key|token|password|secret|access[-_]token|auth[-_]token|bearer[-_]token|client[-_]secret|credentials?|authorization)(?:=|$)/iu
const credentialValue = new RegExp(`(?<![A-Za-z0-9_])(?:${secretShapeSource(true)})(?![A-Za-z0-9_-])`, "iu")

export const CodevalancheAcpLaunchArgumentsSchema = z.array(z.string().max(16_384).refine(value =>
  !value.includes("\0") && !credentialFlag.test(value.trim()) && !credentialValue.test(value))).max(256)

const environmentNames = (value: Record<string, string>) => Object.keys(value).length <= 128
  && Object.keys(value).every(name => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) && !/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/iu.test(name))

/** What the connection store reads back. Kept as before, so a row saved by an older version stays readable. */
export const CodevalancheAcpStoredLaunchEnvironmentSchema = z.record(z.string(), z.string().max(16_384).refine(value => !value.includes("\0")))
  .refine(environmentNames)

// A new setup also refuses a recognisable key as a value: under an ordinary
// name it would still be saved in clear in the connection metadata.
export const CodevalancheAcpLaunchEnvironmentSchema = z.record(z.string(), z.string().max(16_384).refine(value => !value.includes("\0") && !credentialValue.test(value)))
  .refine(environmentNames)
