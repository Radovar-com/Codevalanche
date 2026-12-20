import { readExactSerializableRecord } from "./readExactSerializableRecord.ts"

import { z } from "zod"

const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/u
const ERROR_PATTERN = /^[a-z0-9_:-]+$/u
const HEX_40_UPPER = /^[0-9A-F]{40}$/u
const HEX_48_LOWER = /^[0-9a-f]{48}$/u
const HEX_64_LOWER = /^[0-9a-f]{64}$/u
const HEX_16_UPPER = /^[0-9A-F]{16}$/u
// MAX_ERROR_LENGTH, MAX_DETAIL_LENGTH and MAX_PATH_LENGTH also bound the Tauri
// update validators in desktop/src-tauri/src/commands (generated into update_wire_constants.generated.rs).
const MAX_ERROR_LENGTH = 256
const MAX_MESSAGE_LENGTH = 500
const MAX_RELEASE_NOTES_LENGTH = 32_768
const MAX_RELEASE_NAME_LENGTH = 512
const MAX_RELEASE_DATE_LENGTH = 128
const MAX_DETAIL_LENGTH = 2_048
const MAX_PATH_LENGTH = 4_096
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400

function exactRecord<const Shape extends z.ZodRawShape>(shape: Shape) {
  const expectedKeys = Object.keys(shape)
  return z.unknown().optional().transform((value, context) => {
    const record = readExactSerializableRecord(value, expectedKeys)
    if (record) return record
    context.addIssue({ code: z.ZodIssueCode.custom, message: "exact_serializable_record_required" })
    return z.NEVER
  }).pipe(z.object(shape).strict())
}

const version = z.string().regex(VERSION_PATTERN)
const optionalVersionState = z.union([version, z.literal("")])
const boundedError = z.string().min(1).max(MAX_ERROR_LENGTH).regex(ERROR_PATTERN)
const boundedDetail = z.string().min(1).max(MAX_DETAIL_LENGTH)
  .refine((value) => !/[\r\n\0]/u.test(value), { message: "control_character_forbidden" })
const boundedPath = z.string().min(1).max(MAX_PATH_LENGTH)
  .refine((value) => !/[\r\n\0]/u.test(value), { message: "control_character_forbidden" })

/** Owner of the restart-activity schema id; the Tauri validators read it via scripts/contracts/generate-wire-constants.mjs. */
export const CODEVALANCHE_DESKTOP_UPDATE_RESTART_ACTIVITY_SCHEMA = "codevalanche.update-restart-activity@1"

const CodevalancheDesktopHostUpdateRestartObservationSchema = exactRecord({
  schema: z.literal(CODEVALANCHE_DESKTOP_UPDATE_RESTART_ACTIVITY_SCHEMA),
  nonce: z.string().regex(HEX_48_LOWER),
  fingerprint: z.string().regex(HEX_64_LOWER),
  version,
  rollback: z.boolean(),
  activeTaskCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  observedAtMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
})

const CodevalancheDesktopHostUpdateChecksSchema = exactRecord({
  size: z.enum(["pass", "fail", "not_evaluated"]),
  sha512: z.enum(["pass", "fail", "not_evaluated"]),
  manifest_binding: z.enum(["pass", "fail", "not_evaluated"]),
  version_anti_rollback: z.enum(["pass", "fail", "not_evaluated"]),
  authenticode: z.enum(["pass", "fail", "not_evaluated"]),
})

const CodevalancheDesktopHostUpdateSignerSchema = exactRecord({
  subject: boundedDetail,
  thumbprint: z.string().regex(HEX_40_UPPER),
})

const CodevalancheDesktopHostUpdateAdmittedVerificationSchema = exactRecord({
  state: z.literal("admitted"),
  armed: z.literal(true),
  ok: z.literal(true),
  reason: z.literal("rust_gate_admitted"),
  detail: boundedDetail,
  exeSource: z.literal("packaged"),
  exePath: boundedPath,
  signerPolicyMode: z.literal("pinned-sha256"),
  refusalCode: z.null(),
  checks: CodevalancheDesktopHostUpdateChecksSchema,
  signer: CodevalancheDesktopHostUpdateSignerSchema,
  exitCode: z.literal(0),
}).superRefine((value, context) => {
  const checks = value && typeof value === "object" ? value.checks : null
  if (!checks || typeof checks !== "object") return
  if (
    checks.size !== "pass"
    || checks.sha512 !== "pass"
    || checks.manifest_binding !== "pass"
    || checks.version_anti_rollback !== "pass"
    || checks.authenticode !== "pass"
  ) context.addIssue({ code: z.ZodIssueCode.custom, message: "admitted_verification_checks_required" })
})

const CodevalancheDesktopHostUpdateHandoffIdentitySchema = exactRecord({
  volumeSerialNumber: z.string().regex(HEX_16_UPPER),
  fileId: z.string().regex(HEX_16_UPPER),
  sizeBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  linkCount: z.literal(1),
  attributes: z.number().int().nonnegative().max(0xffff_ffff)
    .refine((attributes) => (attributes & FILE_ATTRIBUTE_REPARSE_POINT) === 0),
})

// The existing unsigned development producer is admitted by native policy.
// This renderer decoder has no build context and only checks its bounded result.
const CodevalancheDesktopHostUpdateUnsignedVerificationSchema = exactRecord({
  mode: z.literal("sha512_unsigned_dev"),
  checks: exactRecord({ size: z.literal("pass"), sha512: z.literal("pass"), authenticode: z.literal("not_evaluated") }),
  detail: boundedDetail,
})

const CodevalancheDesktopHostUpdateUnsignedOpenSuccessSchema = exactRecord({
  ok: z.literal(true), version,
  updaterVerification: CodevalancheDesktopHostUpdateUnsignedVerificationSchema,
  handoffIdentity: z.null(),
  processId: z.number().int().positive().max(0xffff_ffff),
})
const CodevalancheDesktopHostUpdateUnsignedOpenUnauditedSuccessSchema = exactRecord({
  ok: z.literal(true), version, audited: z.literal(false),
  updaterVerification: CodevalancheDesktopHostUpdateUnsignedVerificationSchema,
  handoffIdentity: z.null(),
  processId: z.number().int().positive().max(0xffff_ffff),
})
const CodevalancheDesktopHostUpdateUnsignedInstallSuccessSchema = exactRecord({
  ok: z.literal(true), version, audited: z.boolean(),
  updaterVerification: CodevalancheDesktopHostUpdateUnsignedVerificationSchema,
  handoffIdentity: z.null(),
  processId: z.number().int().positive().max(0xffff_ffff),
})

const CodevalancheDesktopHostUpdateOpenSuccessSchema = exactRecord({
  ok: z.literal(true),
  version,
  updaterVerification: CodevalancheDesktopHostUpdateAdmittedVerificationSchema,
  handoffIdentity: CodevalancheDesktopHostUpdateHandoffIdentitySchema,
  processId: z.number().int().positive().max(0xffff_ffff),
})

const CodevalancheDesktopHostUpdateOpenUnauditedSuccessSchema = exactRecord({
  ok: z.literal(true),
  version,
  audited: z.literal(false),
  updaterVerification: CodevalancheDesktopHostUpdateAdmittedVerificationSchema,
  handoffIdentity: CodevalancheDesktopHostUpdateHandoffIdentitySchema,
  processId: z.number().int().positive().max(0xffff_ffff),
})

const CodevalancheDesktopHostUpdateInstallSuccessSchema = exactRecord({
  ok: z.literal(true),
  version,
  audited: z.boolean(),
  // Only a forward install: there is no rollback (owner, 11 Oct 2026: no revert anywhere).
  updaterVerification: CodevalancheDesktopHostUpdateAdmittedVerificationSchema,
  handoffIdentity: CodevalancheDesktopHostUpdateHandoffIdentitySchema,
  processId: z.number().int().positive().max(0xffff_ffff),
})

const CodevalancheDesktopHostUpdateSimpleFailureSchema = exactRecord({
  ok: z.literal(false),
  error: boundedError,
})

const CodevalancheDesktopHostUpdateObservationSuccessSchema = exactRecord({
  ok: z.literal(true),
  observation: CodevalancheDesktopHostUpdateRestartObservationSchema,
})

const CodevalancheDesktopHostUpdateObservationFailureSchema = exactRecord({
  ok: z.literal(false),
  error: boundedError,
  observation: CodevalancheDesktopHostUpdateRestartObservationSchema,
})

export const CodevalancheDesktopHostUpdateEmptyRequestSchema = z.undefined()
export const CodevalancheDesktopHostUpdateVersionRequestSchema = exactRecord({ version })
export const CodevalancheDesktopHostUpdateObserveRequestSchema = exactRecord({
  operation: z.literal("observe"),
  version,
  rollback: z.boolean(),
})
export const CodevalancheDesktopHostUpdateInstallRequestSchema = exactRecord({
  version,
  acknowledgement: CodevalancheDesktopHostUpdateRestartObservationSchema.optional(),
}).refine((value) => (
  value.acknowledgement === undefined
  || (value.acknowledgement.version === value.version && value.acknowledgement.rollback === false)
), { message: "install_acknowledgement_binding_mismatch" })

/**
 * Owner, 10 Oct 2026: the quit gate arms the install of a ready update for
 * when the app has quit. Only the version crosses, plus `quitConfirmed: true`
 * when the person chose Quit over running work (absent otherwise). `check`
 * asks whether that version could install at quit, arming nothing (About and
 * the sidebar); `skipped` is the code of the reason the quit gate armed
 * nothing, which the shell writes to main.log (live bug #38).
 */
export const CodevalancheDesktopHostUpdateInstallOnQuitRequestSchema = z.union([
  exactRecord({ version }),
  exactRecord({ version, quitConfirmed: z.literal(true) }),
  exactRecord({ version, check: z.literal(true) }),
  exactRecord({ skipped: boundedError }),
])

const CodevalancheDesktopHostUpdateInstallOnQuitArmedSchema = exactRecord({
  ok: z.literal(true),
  version,
  armed: z.literal(true),
})

export const CodevalancheDesktopHostUpdateInstallOnQuitResultSchema = z.union([
  CodevalancheDesktopHostUpdateInstallOnQuitArmedSchema,
  exactRecord({ ok: z.literal(true), version, available: z.literal(true) }),
  CodevalancheDesktopHostUpdateSimpleFailureSchema,
])

/**
 * Rollback phase 2 (12 Oct 2026): what the last install attempt did to the
 * RUNNING build - install_rollback_recovery.rs `last_install_state`, from the
 * installer's journal or the reconciled update audit. `attemptId` names the
 * attempt, so the Studio's notice, once dismissed, stays dismissed for it.
 */
const CodevalancheDesktopHostUpdateLastInstallSchema = exactRecord({
  outcome: z.enum(["succeeded", "rolled_back", "incomplete"]),
  targetVersion: version,
  restoredVersion: optionalVersionState,
  reason: z.string().max(MAX_ERROR_LENGTH)
    .refine((value) => !/\p{Cc}/u.test(value), { message: "control_character_forbidden" }),
  attemptId: z.string().regex(/^(?:journal|journal-[0-9A-Za-z._-]{1,120}|audit-[0-9]{1,20})$/u),
})

export const CodevalancheDesktopHostUpdateStateEventSchema = exactRecord({
  status: z.enum([
    "idle",
    "checking",
    "up-to-date",
    "available",
    "downloading",
    "downloaded",
    "draining",
    "installing",
    "mandatory-blocked",
    "error",
  ]),
  currentVersion: optionalVersionState,
  latestVersion: optionalVersionState,
  percent: z.number().finite().min(0).max(100),
  message: z.string().max(MAX_MESSAGE_LENGTH),
  enabled: z.boolean(),
  releaseNotes: z.string().max(MAX_RELEASE_NOTES_LENGTH),
  releaseName: z.string().max(MAX_RELEASE_NAME_LENGTH),
  releaseDate: z.string().max(MAX_RELEASE_DATE_LENGTH),
  updateMode: z.enum(["optional", "mandatory"]),
  minimumSupportedVersion: optionalVersionState,
  lastInstall: z.union([CodevalancheDesktopHostUpdateLastInstallSchema, z.null()]),
})

export const CodevalancheDesktopHostUpdateStateResultSchema = z.union([
  CodevalancheDesktopHostUpdateStateEventSchema,
  CodevalancheDesktopHostUpdateSimpleFailureSchema,
])
export const CodevalancheDesktopHostUpdateOpenResultSchema = z.union([
  CodevalancheDesktopHostUpdateOpenSuccessSchema,
  CodevalancheDesktopHostUpdateOpenUnauditedSuccessSchema,
  CodevalancheDesktopHostUpdateUnsignedOpenSuccessSchema,
  CodevalancheDesktopHostUpdateUnsignedOpenUnauditedSuccessSchema,
  CodevalancheDesktopHostUpdateSimpleFailureSchema,
])
export const CodevalancheDesktopHostUpdateRestartResultSchema = z.union([
  CodevalancheDesktopHostUpdateInstallSuccessSchema,
  CodevalancheDesktopHostUpdateUnsignedInstallSuccessSchema,
  CodevalancheDesktopHostUpdateObservationSuccessSchema,
  CodevalancheDesktopHostUpdateObservationFailureSchema,
  CodevalancheDesktopHostUpdateSimpleFailureSchema,
])

export function isCodevalancheDesktopHostUpdateResponseForPath(
  path: string,
  response: unknown,
): boolean {
  const schema = path === "updates.openStagedInstaller"
    ? CodevalancheDesktopHostUpdateOpenResultSchema
    : path === "updates.installAndRestart"
      ? CodevalancheDesktopHostUpdateRestartResultSchema
      : path === "updates.installOnQuit"
        ? CodevalancheDesktopHostUpdateInstallOnQuitResultSchema
        : null
  if (!schema) return false
  const parsed = schema.safeParse(response)
  if (!parsed.success || path === "updates.openStagedInstaller" || path === "updates.installOnQuit") return parsed.success
  const value = parsed.data as Record<string, unknown>
  const verification = value.updaterVerification
  if (!verification || typeof verification !== "object" || Array.isArray(verification)) return true
  const state = (verification as Record<string, unknown>).state
  return state === "admitted" || (verification as Record<string, unknown>).mode === "sha512_unsigned_dev"
}

export const CODEVALANCHE_DESKTOP_HOST_UPDATE_SCHEMAS = Object.freeze({
  CodevalancheDesktopHostUpdateEmptyRequest: CodevalancheDesktopHostUpdateEmptyRequestSchema,
  CodevalancheDesktopHostUpdateInstallOnQuitRequest: CodevalancheDesktopHostUpdateInstallOnQuitRequestSchema,
  CodevalancheDesktopHostUpdateInstallOnQuitResult: CodevalancheDesktopHostUpdateInstallOnQuitResultSchema,
  CodevalancheDesktopHostUpdateInstallRequest: CodevalancheDesktopHostUpdateInstallRequestSchema,
  CodevalancheDesktopHostUpdateObserveRequest: CodevalancheDesktopHostUpdateObserveRequestSchema,
  CodevalancheDesktopHostUpdateOpenResult: CodevalancheDesktopHostUpdateOpenResultSchema,
  CodevalancheDesktopHostUpdateRestartResult: CodevalancheDesktopHostUpdateRestartResultSchema,
  CodevalancheDesktopHostUpdateStateEvent: CodevalancheDesktopHostUpdateStateEventSchema,
  CodevalancheDesktopHostUpdateStateResult: CodevalancheDesktopHostUpdateStateResultSchema,
  CodevalancheDesktopHostUpdateVersionRequest: CodevalancheDesktopHostUpdateVersionRequestSchema,
})

export const CODEVALANCHE_DESKTOP_HOST_UPDATE_CONCRETE_SCHEMA_IDS = Object.freeze({
  "updates.getState": Object.freeze(["CodevalancheDesktopHostUpdateEmptyRequest", "CodevalancheDesktopHostUpdateStateResult"]),
  "updates.installAndRestart": Object.freeze(["CodevalancheDesktopHostUpdateInstallRequest", "CodevalancheDesktopHostUpdateRestartResult"]),
  "updates.installOnQuit": Object.freeze(["CodevalancheDesktopHostUpdateInstallOnQuitRequest", "CodevalancheDesktopHostUpdateInstallOnQuitResult"]),
  "updates.observeRestart": Object.freeze(["CodevalancheDesktopHostUpdateObserveRequest", "CodevalancheDesktopHostUpdateRestartResult"]),
  "updates.onEvent": Object.freeze(["CodevalancheDesktopHostUpdateEmptyRequest", "CodevalancheDesktopHostUpdateStateEvent"]),
  "updates.openStagedInstaller": Object.freeze(["CodevalancheDesktopHostUpdateVersionRequest", "CodevalancheDesktopHostUpdateOpenResult"]),
})

export const CODEVALANCHE_DESKTOP_HOST_UPDATE_SUBSCRIPTION_TRANSPORT = Object.freeze({
  path: "updates.onEvent" as const,
  channel: "codevalanche-desktop:update-event" as const,
  subscribeTransport: "ipcRenderer.on" as const,
  callbackPayloadPosition: 1 as const,
  callbackPayloadSchema: "CodevalancheDesktopHostUpdateStateEvent" as const,
  unsubscribeTransport: "ipcRenderer.removeListener" as const,
  returnTransport: "preload_local_unsubscribe_function" as const,
})

export const CODEVALANCHE_DESKTOP_HOST_UPDATE_METHOD_ASSESSMENTS = Object.freeze([
  Object.freeze({ path: "updates.getState", status: "blocked", reason: "The tracker shape is known, but releaseNotes, releaseName, and releaseDate have no producer-side bounds." }),
  Object.freeze({ path: "updates.installAndRestart", status: "cutover_ready", reason: "Version, optional acknowledgement, activity reconciliation, native handoff result, and audit status are exact." }),
  Object.freeze({ path: "updates.installOnQuit", status: "cutover_ready", reason: "Only a bounded version with an optional literal quitConfirmed or check, or a bounded skip code, cross; the armed and available answers are exact and the shell re-verifies at exit." }),
  Object.freeze({ path: "updates.observeRestart", status: "cutover_ready", reason: "The observation request and bounded nonce/fingerprint response are exact." }),
  Object.freeze({ path: "updates.onEvent", status: "blocked", reason: "Preload subscribes and unsubscribes exactly, but no production publisher currently sends this channel." }),
  Object.freeze({ path: "updates.openStagedInstaller", status: "cutover_ready", reason: "Only a bounded version crosses; Rust handoff identity and PID are explicit in success." }),
] as const)
