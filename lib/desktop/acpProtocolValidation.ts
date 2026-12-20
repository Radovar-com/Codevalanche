import { z } from "zod"

/** Protocol-only leaf: owns no driver construction, provider policy or authority. */
/** Dynamic provider extensions are JSON, not unchecked application objects. */
export type CodevalancheAcpJsonValue =
  | null | boolean | number | string
  | readonly CodevalancheAcpJsonValue[]
  | { readonly [key: string]: CodevalancheAcpJsonValue }

type CodevalancheAcpJsonObject = { readonly [key: string]: CodevalancheAcpJsonValue }

/** UTF-16 units match the existing transport buffer ceiling; never truncate. */
export const CODEVALANCHE_ACP_DYNAMIC_LIMITS = Object.freeze({
  maxStringUnits: 16 * 1024 * 1024,
  // A JSON node needs at least one wire unit: derived from the same ceiling.
  maxNodes: 16 * 1024 * 1024,
})

export function isCodevalancheAcpJsonValue(value: unknown): value is CodevalancheAcpJsonValue {
  const pending: Array<{ value: unknown; exiting?: object }> = [{ value }]
  const active = new Set<object>()
  let nodes = 0
  let stringUnits = 0
  while (pending.length) {
    const entry = pending.pop()!
    if (entry.exiting) { active.delete(entry.exiting); continue }
    if (++nodes > CODEVALANCHE_ACP_DYNAMIC_LIMITS.maxNodes) return false
    const item = entry.value
    if (typeof item === "string") stringUnits += item.length
    else if (typeof item === "number") { if (!Number.isFinite(item)) return false }
    else if (item !== null && typeof item !== "boolean") {
      if (typeof item !== "object") return false
      if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype
        && Object.getPrototypeOf(item) !== null) return false
      if (active.has(item)) return false
      active.add(item)
      pending.push({ value: null, exiting: item })
      const descriptors = Object.getOwnPropertyDescriptors(item)
      if (Object.getOwnPropertySymbols(item).length) return false
      if (Array.isArray(item) && Object.keys(descriptors).length !== item.length + 1) return false
      for (const [key, descriptor] of Object.entries(descriptors)) {
        if (Array.isArray(item) && key === "length") continue
        if (!("value" in descriptor) || !descriptor.enumerable) return false
        if (!Array.isArray(item)) stringUnits += key.length
        pending.push({ value: descriptor.value })
      }
    }
    if (stringUnits > CODEVALANCHE_ACP_DYNAMIC_LIMITS.maxStringUnits) return false
  }
  return true
}

const json = z.custom<CodevalancheAcpJsonValue>(isCodevalancheAcpJsonValue)
const jsonObject = z.record(z.string(), json)
const nonempty = z.string().min(1)
const integer = z.number().int()
const params = z.union([jsonObject, z.array(json)])
// Provider diagnostic fields retain the transport's established fallback semantics.
const rpcError = jsonObject
const request = z.object({
  jsonrpc: z.literal("2.0"), method: nonempty, params: params.optional(),
  id: z.union([integer.safe(), nonempty]).optional(), result: z.never().optional(), error: z.never().optional(),
}).catchall(json)
const response = z.object({
  jsonrpc: z.literal("2.0"), id: z.union([z.number().finite(), z.string(), z.null()]),
  method: z.never().optional(), params: json.optional(),
  result: json.optional(), error: rpcError.optional(),
}).catchall(json).refine(value => ("result" in value) !== ("error" in value))
const envelope = z.union([request, response])

export function isCodevalancheAcpEnvelope(value: unknown): value is CodevalancheAcpJsonObject {
  return isCodevalancheAcpJsonValue(value) && envelope.safeParse(value).success
}

const capabilities = z.object({
  loadSession: z.boolean().optional(),
  promptCapabilities: z.object({
    image: z.boolean().optional(), audio: z.boolean().optional(), embeddedContext: z.boolean().optional(),
  }).catchall(json).optional(),
}).catchall(json)
const initialize = z.object({
  protocolVersion: integer,
  authMethods: z.array(z.object({
    id: nonempty, name: z.string().optional(), description: z.string().optional(),
  }).catchall(json)).optional(),
  agentCapabilities: capabilities.optional(),
}).catchall(json)
const sessionState = z.object({
  models: z.object({ currentModelId: nonempty.optional(), availableModels: z.array(jsonObject).optional() }).catchall(json).optional(),
  modes: z.object({ currentModeId: nonempty.optional(), availableModes: z.array(jsonObject).optional() }).catchall(json).optional(),
}).catchall(json)
const sessionNew = sessionState.extend({ sessionId: nonempty })
const prompt = z.object({ stopReason: nonempty, usage: json.optional() }).catchall(json)
const update = z.object({
  sessionId: z.string(),
  update: z.object({ sessionUpdate: nonempty }).catchall(json),
}).catchall(json)
const permission = z.object({
  sessionId: z.string(), toolCall: json.optional(), options: json.optional(),
}).catchall(json)
const permissionOption = z.object({
  optionId: nonempty,
  // Legacy ACP fixtures omit names; the runtime retains its empty-name fallback.
  kind: z.enum(["allow_once", "allow_always", "reject_once", "reject_always"]),
}).catchall(json)

function accepts(schema: z.ZodTypeAny, value: unknown): value is CodevalancheAcpJsonObject {
  return isCodevalancheAcpJsonValue(value) && schema.safeParse(value).success
}

/** Validate only received structures, preserving the original object and all extensions. */
export function isCodevalancheAcpResult(method: string, value: unknown): value is CodevalancheAcpJsonObject {
  switch (method) {
    case "initialize": return accepts(initialize, value)
    case "authenticate": return accepts(jsonObject, value)
    case "session/new": return accepts(sessionNew, value)
    case "session/load": return accepts(sessionState, value)
    case "session/prompt": return accepts(prompt, value)
    default: return accepts(jsonObject, value)
  }
}

export function isCodevalancheAcpUpdate(value: unknown): value is CodevalancheAcpJsonObject & {
  sessionId: string; update: CodevalancheAcpJsonObject & { sessionUpdate: string }
} { return accepts(update, value) }

export function isCodevalancheAcpPermission(value: unknown): value is CodevalancheAcpJsonObject & {
  sessionId: string
} { return accepts(permission, value) }

export function isCodevalancheAcpPermissionOption(value: unknown): value is CodevalancheAcpJsonObject & {
  optionId: string; kind: "allow_once" | "allow_always" | "reject_once" | "reject_always"
} { return accepts(permissionOption, value) }
