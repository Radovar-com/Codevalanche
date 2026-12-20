import { readExactSerializableRecord } from "./readExactSerializableRecord.ts"

import { z } from "zod"

const ACCOUNT_REF_PATTERN = /^acct_[A-Za-z0-9_-]{43}$/u
const ERROR_CODE_PATTERN = /^[a-z0-9_:-]+$/u
const MAX_ERROR_CODE_LENGTH = 256
const MAX_IDENTIFIER_LENGTH = 256
const MAX_DISPLAY_NAME_LENGTH = 512
const MAX_EMAIL_LENGTH = 320
const MAX_URL_LENGTH = 2_048
const MAX_ROLE_LENGTH = 128
const MAX_ROLES = 64
const MAX_ACCOUNTS = 32

function readExactSerializableArray(value: unknown, maximumLength: number): unknown[] | null {
  if (!Array.isArray(value) || value.length > maximumLength) return null
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) return null
    const keys = Reflect.ownKeys(value)
    if (
      keys.length !== value.length + 1
      || keys[value.length] !== "length"
      || keys.slice(0, -1).some((key, index) => key !== String(index))
    ) return null
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const entries: unknown[] = []
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = descriptors[String(index)]
      if (!descriptor || descriptor.enumerable !== true || !("value" in descriptor)) return null
      entries.push(descriptor.value)
    }
    return entries
  } catch {
    return null
  }
}

function exactRecord<const Shape extends z.ZodRawShape>(shape: Shape) {
  const expectedKeys = Object.keys(shape)
  return z.unknown().optional().transform((value, context) => {
    const record = readExactSerializableRecord(value, expectedKeys)
    if (record) return record
    context.addIssue({ code: z.ZodIssueCode.custom, message: "exact_serializable_record_required" })
    return z.NEVER
  }).pipe(z.object(shape).strict())
}

function exactArray<Entry extends z.ZodTypeAny>(entry: Entry, maximumLength: number) {
  return z.unknown().optional().transform((value, context) => {
    const array = readExactSerializableArray(value, maximumLength)
    if (array) return array
    context.addIssue({ code: z.ZodIssueCode.custom, message: "exact_serializable_array_required" })
    return z.NEVER
  }).pipe(z.array(entry).max(maximumLength))
}

const boundedIdentifier = z.string().min(1).max(MAX_IDENTIFIER_LENGTH)
const boundedNullableIdentifier = boundedIdentifier.nullable()
const boundedErrorCode = z.string()
  .min(1)
  .max(MAX_ERROR_CODE_LENGTH)
  .regex(ERROR_CODE_PATTERN)
const boundedHttpUrl = z.string()
  .max(MAX_URL_LENGTH)
  .url()
  .refine((value) => value.startsWith("https://") || value.startsWith("http://"))
const isoTimestamp = z.string().datetime({ offset: true })
const accountRef = z.string().regex(ACCOUNT_REF_PATTERN)
const roles = exactArray(z.string().min(1).max(MAX_ROLE_LENGTH), MAX_ROLES)

const CodevalancheDesktopHostAccountAuthCapabilitiesSchema = exactRecord({
  accounts: z.enum(["configured", "disabled", "misconfigured"]),
  signup: z.boolean(),
  google: z.boolean(),
  apple: z.boolean(),
  github: z.boolean(),
  localFallback: z.boolean(),
})

const CodevalancheDesktopHostAccountAuthUserSchema = exactRecord({
  userId: boundedNullableIdentifier,
  tenantId: boundedNullableIdentifier,
  displayName: z.string().max(MAX_DISPLAY_NAME_LENGTH).nullable(),
  email: z.string().max(MAX_EMAIL_LENGTH).nullable(),
  avatarUrl: boundedHttpUrl.nullable(),
  roles,
  issuer: boundedHttpUrl.nullable(),
  created: z.boolean(),
})

const CodevalancheDesktopHostAccountAuthOfflineSchema = z.union([exactRecord({
  active: z.literal(true),
  graceUntil: isoTimestamp,
  lastOnlineAuthAt: isoTimestamp,
}), exactRecord({
  active: z.literal(true),
  unlimited: z.literal(true),
  graceUntil: z.null(),
  lastOnlineAuthAt: isoTimestamp,
})])

const CodevalancheDesktopHostAccountAuthStateSchema = exactRecord({
  // `restoring` is the boot-time re-establishment of a stored session, which no
  // renderer starts and which is published before the window navigates: a
  // chrome that mounts while it runs reads it as "identity not yet known".
  phase: z.enum([
    "idle",
    "restoring",
    "waiting_browser",
    "exchanging",
    "admitting",
    "success",
    "error",
  ]),
  // `restore` is the boot-time re-establishment of a stored session: no browser
  // round trip, no mode the renderer can ask for. It has always crossed on the
  // success frame (`account_auth.rs`, `restore_at_boot`) and the failure frame
  // added on 2026-09-11 carries it too, so the contract has to name it.
  mode: z
    .enum(["signin", "signup", "google", "apple", "github", "skip", "switch", "restore"])
    .nullable(),
  errorCode: boundedErrorCode.nullable(),
  user: CodevalancheDesktopHostAccountAuthUserSchema.nullable(),
  offline: CodevalancheDesktopHostAccountAuthOfflineSchema.nullable(),
  capabilities: CodevalancheDesktopHostAccountAuthCapabilitiesSchema,
})

const CodevalancheDesktopHostAccountAuthIpcErrorSchema = exactRecord({
  ok: z.literal(false),
  error: z.enum([
    "unauthorized_sender",
    "host_authority_unavailable",
    "account_auth_not_ready",
    "account_auth_not_implemented",
    "account_auth_skip_unavailable",
    "account_auth_request_invalid",
    "account_auth_result_invalid",
  ]),
})

const CodevalancheDesktopHostAccountAuthStateSuccessSchema = exactRecord({
  ok: z.literal(true),
  state: CodevalancheDesktopHostAccountAuthStateSchema,
})

const CodevalancheDesktopHostAccountSummarySchema = exactRecord({
  accountRef,
  active: z.boolean(),
  userId: boundedNullableIdentifier,
  tenantId: boundedNullableIdentifier,
  displayName: z.string().max(MAX_DISPLAY_NAME_LENGTH).nullable(),
  email: z.string().max(MAX_EMAIL_LENGTH).nullable(),
  avatarUrl: boundedHttpUrl.nullable(),
  roles,
  created: z.boolean(),
  lastOnlineAuthAt: isoTimestamp.nullable(),
})

const CodevalancheDesktopHostAccountListSuccessStateSchema = exactRecord({
  ok: z.literal(true),
  activeAccountRef: accountRef.nullable(),
  accounts: exactArray(CodevalancheDesktopHostAccountSummarySchema, MAX_ACCOUNTS),
})

const CodevalancheDesktopHostAccountListFailureStateSchema = exactRecord({
  ok: z.literal(false),
  reason: boundedErrorCode,
  activeAccountRef: z.null(),
  accounts: exactArray(CodevalancheDesktopHostAccountSummarySchema, 0),
})

const CodevalancheDesktopHostAccountAuthListSuccessSchema = exactRecord({
  ok: z.literal(true),
  state: z.union([
    CodevalancheDesktopHostAccountListSuccessStateSchema,
    CodevalancheDesktopHostAccountListFailureStateSchema,
  ]),
})

export const CodevalancheDesktopHostAccountAuthStartRequestSchema = z.enum([
  "signin",
  "signup",
  "google",
  "apple",
  "github",
])
export const CodevalancheDesktopHostAccountAuthSwitchAccountRequestSchema = exactRecord({
  accountRef,
})
export const CodevalancheDesktopHostAccountAuthStateEventSchema = CodevalancheDesktopHostAccountAuthStateSchema
export const CodevalancheDesktopHostAccountAuthStateCommandResultSchema = z.union([
  CodevalancheDesktopHostAccountAuthStateSuccessSchema,
  CodevalancheDesktopHostAccountAuthIpcErrorSchema,
])
export const CodevalancheDesktopHostAccountAuthListAccountsResultSchema = z.union([
  CodevalancheDesktopHostAccountAuthListSuccessSchema,
  CodevalancheDesktopHostAccountAuthIpcErrorSchema,
])

const CODEVALANCHE_DESKTOP_HOST_ACCOUNT_AUTH_CONCRETE_SCHEMA_IDS = Object.freeze({
  "accountAuth.cancel": Object.freeze([
    "CodevalancheDesktopHostAccountAuthEmptyRequest",
    "CodevalancheDesktopHostAccountAuthStateCommandResult",
  ]),
  "accountAuth.getState": Object.freeze([
    "CodevalancheDesktopHostAccountAuthEmptyRequest",
    "CodevalancheDesktopHostAccountAuthStateCommandResult",
  ]),
  "accountAuth.onState": Object.freeze([
    "CodevalancheDesktopHostAccountAuthOnStateRequest",
    "CodevalancheDesktopHostAccountAuthStateEvent",
  ]),
  "accountAuth.signOut": Object.freeze([
    "CodevalancheDesktopHostAccountAuthEmptyRequest",
    "CodevalancheDesktopHostAccountAuthStateCommandResult",
  ]),
  "accountAuth.skip": Object.freeze([
    "CodevalancheDesktopHostAccountAuthEmptyRequest",
    "CodevalancheDesktopHostAccountAuthStateCommandResult",
  ]),
  "accountAuth.start": Object.freeze([
    "CodevalancheDesktopHostAccountAuthStartRequest",
    "CodevalancheDesktopHostAccountAuthStateCommandResult",
  ]),
})

const CODEVALANCHE_DESKTOP_HOST_ACCOUNT_AUTH_BLOCKED_FUTURE_SCHEMA_IDS = Object.freeze({
  "accountAuth.listAccounts": Object.freeze([
    "CodevalancheDesktopHostAccountAuthEmptyRequest",
    "CodevalancheDesktopHostAccountAuthListAccountsResult",
  ]),
  "accountAuth.switchAccount": Object.freeze([
    "CodevalancheDesktopHostAccountAuthSwitchAccountRequest",
    "CodevalancheDesktopHostAccountAuthStateCommandResult",
  ]),
})

/**
 * The cutover map includes the six audited ids and the two blocked ids.
 * Blocked describes the ELECTRON producer (no renderer consumer, and an
 * unbounded string accepted before the controller lookup); the schemas
 * themselves are exact, and the Tauri adapter is what enforces them, so the
 * central contract carries all eight.
 */
export const CODEVALANCHE_DESKTOP_HOST_ACCOUNT_AUTH_CUTOVER_SCHEMA_IDS = Object.freeze({
  ...CODEVALANCHE_DESKTOP_HOST_ACCOUNT_AUTH_CONCRETE_SCHEMA_IDS,
  ...CODEVALANCHE_DESKTOP_HOST_ACCOUNT_AUTH_BLOCKED_FUTURE_SCHEMA_IDS,
})
