import { z } from "zod"
import {
  CodevalancheConnectionActivateRequestSchema,
  CodevalancheConnectionCreateRequestSchema,
  CodevalancheConnectionDiscardRequestSchema,
  CodevalancheConnectionDeleteRequestSchema,
  CodevalancheConnectionInstanceIdSchema,
  CodevalancheConnectionPrepareRequestSchema,
  CodevalancheConnectionPublicDtoSchema,
} from "../../ai/codevalancheConnectionsContracts.ts"

/** Closed native refusals. Neither an exception message nor a request is a public error. */
const CODEVALANCHE_DESKTOP_CONNECTION_ERRORS = [
  "unauthorized_sender", "host_authority_unavailable", "connection_request_invalid",
  "connection_not_found", "connection_request_conflict", "connection_revision_conflict",
  "connection_mutation_prepared", "connection_mutation_mismatch", "connection_credential_mismatch",
  "connection_store_invalid", "connection_not_active", "connection_provider_unsupported",
  "connection_decrypt_failed", "connection_publication_failed", "encryption_unavailable",
  "encryption_failed", "unknown_provider", "empty_secret", "secret_too_large",
  "secret_store_invalid_json", "secret_store_invalid_version", "secret_store_invalid_shape",
  "secret_store_read_failed", "secret_store_permission_failed", "secret_store_write_failed",
  "connection_deleted", "connection_delete_pending",
] as const
const FailureSchema = z.object({ ok: z.literal(false), error: z.enum(CODEVALANCHE_DESKTOP_CONNECTION_ERRORS) }).strict()
const MetadataReceipt = { metadataState: z.enum(["current", "pending"]).optional() }
const ListSchema = z.union([
  z.object({ ok: z.literal(true), ...MetadataReceipt, connections: z.array(CodevalancheConnectionPublicDtoSchema).superRefine((rows, context) => {
    if (new Set(rows.map((row) => row.connectionId)).size !== rows.length) context.addIssue({ code: z.ZodIssueCode.custom, message: "duplicate_connection" })
  }) }).strict(), FailureSchema,
])
const WriteSchema = z.union([z.object({ ok: z.literal(true), ...MetadataReceipt, connection: CodevalancheConnectionPublicDtoSchema }).strict(), FailureSchema])
const ActivateSchema = z.union([z.object({ ok: z.literal(true), ...MetadataReceipt, connection: CodevalancheConnectionPublicDtoSchema, runtimeState: z.enum(["ready", "mutation_pending"]) }).strict(), FailureSchema])
const PrepareSchema = z.union([z.object({
  ok: z.literal(true), ...MetadataReceipt, connectionId: CodevalancheConnectionInstanceIdSchema,
  mutationId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/u),
  baseRevision: z.number().int().nonnegative().safe(), preparedRevision: z.number().int().positive().safe(),
}).strict().refine((row) => row.preparedRevision === row.baseRevision + 1), FailureSchema])
const DeleteSchema = z.union([z.object({ ok: z.literal(true), ...MetadataReceipt,
  connectionId: CodevalancheConnectionInstanceIdSchema, runtimeState: z.enum(["ready", "mutation_pending"]),
}).strict(), FailureSchema])

/** Refuse getters, prototypes, symbols and non-JSON data before schema traversal. */
function hasOnlySerializableData(value: unknown, depth = 0, ancestors = new WeakSet<object>()): boolean {
  if (depth > 24) return false
  if (value === null || typeof value === "boolean") return true
  if (typeof value === "string") return !value.includes("\0")
  if (typeof value === "number") return Number.isFinite(value)
  if (typeof value !== "object") return false
  if (ancestors.has(value)) return false
  ancestors.add(value)
  try {
    const array = Array.isArray(value)
    const prototype = Object.getPrototypeOf(value)
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const keys = Reflect.ownKeys(value)
    if (array && keys.length !== (value as unknown[]).length + 1) return false
    for (const key of keys) {
      if (array && key === "length") continue
      const descriptor = typeof key === "string" ? descriptors[key] : undefined
      if (!descriptor || descriptor.enumerable !== true || !("value" in descriptor)
        || !hasOnlySerializableData(descriptor.value, depth + 1, ancestors)) return false
    }
    return true
  } catch { return false }
  finally { ancestors.delete(value) }
}

function sameWireData(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const keys = Object.keys(leftRecord)
  return keys.length === Object.keys(rightRecord).length
    && keys.every((key) => Object.hasOwn(rightRecord, key) && sameWireData(leftRecord[key], rightRecord[key]))
}

function parseExact<TSchema extends z.ZodTypeAny>(schema: TSchema, value: unknown): z.output<TSchema> | null {
  if (!hasOnlySerializableData(value)) return null
  try {
    const result = schema.safeParse(value)
    // A bridge validates the wire form; it does not trim or coerce a different request.
    return result.success && sameWireData(result.data, value) ? result.data : null
  } catch { return null }
}

export const parseCodevalancheDesktopConnectionCreateRequest = (value: unknown) => {
  const parsed = parseExact(CodevalancheConnectionCreateRequestSchema, value)
  return parsed && parsed.requestId === parsed.requestId.toLowerCase() ? parsed : null
}
export const parseCodevalancheDesktopConnectionPrepareRequest = (value: unknown) => parseExact(CodevalancheConnectionPrepareRequestSchema, value)
export const parseCodevalancheDesktopConnectionActivateRequest = (value: unknown) => parseExact(CodevalancheConnectionActivateRequestSchema, value)
export const parseCodevalancheDesktopConnectionDiscardRequest = (value: unknown) => parseExact(CodevalancheConnectionDiscardRequestSchema, value)
export const parseCodevalancheDesktopConnectionDeleteRequest = (value: unknown) => {
  const parsed = parseExact(CodevalancheConnectionDeleteRequestSchema, value)
  return parsed && parsed.requestId === parsed.requestId.toLowerCase() ? parsed : null
}
export const parseCodevalancheDesktopConnectionDeleteResult = (value: unknown) => parseExact(DeleteSchema, value)
export const parseCodevalancheDesktopConnectionListResult = (value: unknown) => parseExact(ListSchema, value)
export const parseCodevalancheDesktopConnectionWriteResult = (value: unknown) => parseExact(WriteSchema, value)
export const parseCodevalancheDesktopConnectionActivateResult = (value: unknown) => parseExact(ActivateSchema, value)
export const parseCodevalancheDesktopConnectionPrepareResult = (value: unknown) => parseExact(PrepareSchema, value)

export const CODEVALANCHE_DESKTOP_HOST_CONNECTIONS_SCHEMA_IDS = Object.freeze({
  "secrets.connectionActivate": Object.freeze(["CodevalancheDesktopHostConnectionActivateRequest", "CodevalancheDesktopHostConnectionActivateResult"]),
  "secrets.connectionCreate": Object.freeze(["CodevalancheDesktopHostConnectionCreateRequest", "CodevalancheDesktopHostConnectionCreateResult"]),
  "secrets.connectionDelete": Object.freeze(["CodevalancheDesktopHostConnectionDeleteRequest", "CodevalancheDesktopHostConnectionDeleteResult"]),
  "secrets.connectionDiscard": Object.freeze(["CodevalancheDesktopHostConnectionDiscardRequest", "CodevalancheDesktopHostConnectionDiscardResult"]),
  "secrets.connectionPrepare": Object.freeze(["CodevalancheDesktopHostConnectionPrepareRequest", "CodevalancheDesktopHostConnectionPrepareResult"]),
  "secrets.connectionsList": Object.freeze(["CodevalancheDesktopHostConnectionsListRequest", "CodevalancheDesktopHostConnectionsListResult"]),
})
