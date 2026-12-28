import {
  ACCOUNT_REF_CHARS, ACCOUNTS, ACCOUNTS_MAX, DISPLAY_NAME_MAX, EMAIL_MAX, ERROR_CODE_MAX, ID_MAX, MODES, PHASES, ROLE_MAX,
  ROLES_MAX, STATE_MODES, TOP_LEVEL_ERRORS, URL_MAX,
  type ACCOUNT_FIELDS, type CAPABILITY_FIELDS, type GUEST_FIELDS, type OFFLINE_FIELDS, type USER_FIELDS,
  type StateReply, type StateView,
} from "../../generated/contracts/account-state-view.ts"
import type { AccountList, UnavailableList } from "../../generated/contracts/account-list-view.ts"
import { readExactSerializableRecord } from "./readExactSerializableRecord.ts"
import { z } from "zod"

const ACCOUNT_REF_PATTERN = new RegExp(`^acct_[A-Za-z0-9_-]{${ACCOUNT_REF_CHARS}}$`, "u")
const ERROR_CODE_PATTERN = /^[a-z0-9_:-]+$/u

/** Exactly the fields the shell lets through: a missing or extra one does not compile. */
type FieldReaders<Names extends readonly string[]> = { [K in Names[number]]: z.ZodType }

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

const boundedIdentifier = z.string().min(1).max(ID_MAX)
const boundedNullableIdentifier = boundedIdentifier.nullable()
const boundedErrorCode = z.string()
  .min(1)
  .max(ERROR_CODE_MAX)
  .regex(ERROR_CODE_PATTERN)
const boundedHttpUrl = z.string()
  .max(URL_MAX)
  .url()
  .refine((value) => value.startsWith("https://") || value.startsWith("http://"))
const isoTimestamp = z.string().datetime({ offset: true })
const accountRef = z.string().regex(ACCOUNT_REF_PATTERN)
const roles = exactArray(z.string().min(1).max(ROLE_MAX), ROLES_MAX)

const CodevalancheDesktopHostAccountAuthCapabilitiesSchema = exactRecord({
  accounts: z.enum(ACCOUNTS),
  signup: z.boolean(),
  google: z.boolean(),
  apple: z.boolean(),
  github: z.boolean(),
  localFallback: z.boolean(),
} satisfies FieldReaders<typeof CAPABILITY_FIELDS>)

const CodevalancheDesktopHostAccountAuthUserSchema = exactRecord({
  userId: boundedNullableIdentifier,
  tenantId: boundedNullableIdentifier,
  displayName: z.string().max(DISPLAY_NAME_MAX).nullable(),
  email: z.string().max(EMAIL_MAX).nullable(),
  avatarUrl: boundedHttpUrl.nullable(),
  roles,
  issuer: boundedHttpUrl.nullable(),
  created: z.boolean(),
} satisfies FieldReaders<typeof USER_FIELDS>)

const CodevalancheDesktopHostAccountAuthOfflineSchema = z.union([exactRecord({
  active: z.literal(true),
  graceUntil: isoTimestamp,
  lastOnlineAuthAt: isoTimestamp,
} satisfies FieldReaders<typeof OFFLINE_FIELDS>), exactRecord({
  active: z.literal(true),
  unlimited: z.literal(true),
  graceUntil: z.null(),
  lastOnlineAuthAt: isoTimestamp,
} satisfies FieldReaders<typeof GUEST_FIELDS>)])

const CodevalancheDesktopHostAccountAuthStateSchema = exactRecord({
  // `restoring` is the boot-time re-establishment of a stored session, which no
  // renderer starts and which is published before the window navigates: a
  // chrome that mounts while it runs reads it as "identity not yet known".
  phase: z.enum(PHASES),
  // `restore` is the boot-time re-establishment of a stored session: no browser
  // round trip, no mode the renderer can ask for. It has always crossed on the
  // success frame (`account_auth.rs`, `restore_at_boot`) and the failure frame
  // added on 2026-09-11 carries it too, so the contract has to name it.
  mode: z.enum(STATE_MODES).nullable(),
  errorCode: boundedErrorCode.nullable(),
  user: CodevalancheDesktopHostAccountAuthUserSchema.nullable(),
  offline: CodevalancheDesktopHostAccountAuthOfflineSchema.nullable(),
  capabilities: CodevalancheDesktopHostAccountAuthCapabilitiesSchema,
} satisfies { [K in keyof StateView]: z.ZodType<StateView[K]> })

const CodevalancheDesktopHostAccountAuthIpcErrorSchema = exactRecord({
  ok: z.literal(false),
  error: z.enum(TOP_LEVEL_ERRORS),
})

const CodevalancheDesktopHostAccountAuthStateSuccessSchema = exactRecord({
  ok: z.literal(true),
  state: CodevalancheDesktopHostAccountAuthStateSchema,
} satisfies { [K in keyof StateReply]: z.ZodType<StateReply[K]> })

const CodevalancheDesktopHostAccountSummarySchema = exactRecord({
  accountRef,
  active: z.boolean(),
  userId: boundedNullableIdentifier,
  tenantId: boundedNullableIdentifier,
  displayName: z.string().max(DISPLAY_NAME_MAX).nullable(),
  email: z.string().max(EMAIL_MAX).nullable(),
  avatarUrl: boundedHttpUrl.nullable(),
  roles,
  created: z.boolean(),
  lastOnlineAuthAt: isoTimestamp.nullable(),
} satisfies FieldReaders<typeof ACCOUNT_FIELDS>)

const CodevalancheDesktopHostAccountListSuccessStateSchema = exactRecord({
  ok: z.literal(true),
  activeAccountRef: accountRef.nullable(),
  accounts: exactArray(CodevalancheDesktopHostAccountSummarySchema, ACCOUNTS_MAX),
} satisfies { [K in keyof AccountList]: z.ZodType<AccountList[K]> })

const CodevalancheDesktopHostAccountListFailureStateSchema = exactRecord({
  ok: z.literal(false),
  reason: boundedErrorCode,
  activeAccountRef: z.null(),
  accounts: exactArray(CodevalancheDesktopHostAccountSummarySchema, 0),
} satisfies { [K in keyof UnavailableList]: z.ZodType<UnavailableList[K]> })

const CodevalancheDesktopHostAccountAuthListSuccessSchema = exactRecord({
  ok: z.literal(true),
  state: z.union([
    CodevalancheDesktopHostAccountListSuccessStateSchema,
    CodevalancheDesktopHostAccountListFailureStateSchema,
  ]),
})

export const CodevalancheDesktopHostAccountAuthStartRequestSchema = z.enum(MODES)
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
