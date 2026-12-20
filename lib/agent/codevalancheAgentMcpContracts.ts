import { createHash } from "node:crypto"

export const CODEVALANCHE_AGENT_MCP_LIMITS = Object.freeze({
  maximumServers: 32,
  maximumToolsPerServer: 256,
  maximumDescriptionBytes: 4_096,
  maximumDescriptorBytes: 65_536,
  maximumCatalogBytes: 4_194_304,
  maximumSchemaBytes: 32_768,
  maximumSchemaTokens: 8_192,
  maximumJsonDepth: 32,
  maximumArgumentsBytes: 262_144,
  maximumResultBytes: 1_048_576,
  maximumDiagnosticBytes: 262_144,
  maximumDiagnosticNodes: 8_192,
  maximumSearchQueryChars: 512,
  maximumSearchResults: 32,
  discoveryLeaseTtlMs: 30_000,
  maximumActiveDiscoveryLeases: 256,
  maximumDiscoveryLeaseTombstones: 512,
  maximumIdGenerationAttempts: 16,
  maximumToolPages: 32,
  maximumCursorChars: 1_024,
  maximumActiveOperations: 64,
  maximumOperationTombstones: 256,
  minimumTimeoutMs: 1,
  maximumTimeoutMs: 120_000,
  maximumEphemeralAuthorityTtlMs: 30_000,
} as const)

const TOOL_KEYS = new Set([
  "name",
  "title",
  "description",
  "inputSchema",
  "outputSchema",
  "annotations",
  "execution",
  "icons",
  "_meta",
])
const SEARCH_INPUT_KEYS = new Set(["query", "serverId", "limit"])
const CALL_INPUT_KEYS = new Set([
  "serverId",
  "toolName",
  "schemaRevision",
  "discoveryLeaseId",
  "arguments",
])
const RESULT_KEYS = new Set(["content", "structuredContent", "isError", "_meta"])
const UNSAFE_JSON_KEYS = new Set(["__proto__", "prototype", "constructor"])
const SECRET_KEY = /(?:secret|token|password|authorization|credential|cookie|code.?verifier|private.?key|api.?key)/i
const CREDENTIAL = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g
const SENSITIVE_PARAMETER = /^(?:code|token|access_token|refresh_token|id_token|client_secret|code_verifier|api[-_]?key|password|secret|auth|authorization|cookie)$/i

export type CodevalancheAgentMcpContractErrorCode =
  | "invalid_input"
  | "malformed_descriptor"
  | "descriptor_too_large"
  | "schema_token_cap_exceeded"
  | "duplicate_tool_identity"
  | "malformed_result"
  | "result_too_large"

export class CodevalancheAgentMcpContractError extends Error {
  readonly code: CodevalancheAgentMcpContractErrorCode

  constructor(code: CodevalancheAgentMcpContractErrorCode, message: string) {
    super(`${code}: ${message}`)
    this.name = "CodevalancheAgentMcpContractError"
    this.code = code
  }
}

type CodevalancheAgentMcpToolIdentity = Readonly<{
  serverId: string
  toolName: string
  schemaRevision: string
}>

export type CodevalancheAgentMcpToolDescriptor = Readonly<{
  identity: CodevalancheAgentMcpToolIdentity
  title?: string
  description: string
  inputSchema: Readonly<Record<string, unknown>>
  outputSchema?: Readonly<Record<string, unknown>>
  annotations?: Readonly<Record<string, unknown>>
  taskSupport: "forbidden" | "optional" | "required"
  authority: "untrusted_hint_only"
}>

export type CodevalancheAgentMcpSearchInput = Readonly<{
  query: string
  serverId?: string
  limit: number
}>

export type CodevalancheAgentMcpCallInput = Readonly<{
  serverId: string
  toolName: string
  schemaRevision: string
  discoveryLeaseId: string
  arguments: Readonly<Record<string, unknown>>
  argumentsSha256: string
}>

export function canonicalizeCodevalancheAgentMcpJson(value: unknown): string {
  return JSON.stringify(normalizeJson(value, 0, Number.POSITIVE_INFINITY, new WeakSet<object>(), "invalid_input"))
}

export function hashCodevalancheAgentMcpValue(value: unknown): string {
  return createHash("sha256").update(canonicalizeCodevalancheAgentMcpJson(value), "utf8").digest("hex")
}

export function buildCodevalancheAgentMcpCallRiskKey(
  input: Pick<CodevalancheAgentMcpCallInput, "serverId" | "toolName" | "schemaRevision" | "argumentsSha256">,
): string {
  return `mcp.call:v1:${hashCodevalancheAgentMcpValue({
    serverId: input.serverId,
    toolName: input.toolName,
    schemaRevision: input.schemaRevision,
    argumentsSha256: input.argumentsSha256,
  })}`
}

export function projectCodevalancheAgentMcpToolList(input: Readonly<{
  serverId: string
  raw: unknown
  estimateTokens?: (value: unknown) => number
}>): ReadonlyArray<CodevalancheAgentMcpToolDescriptor> {
  const serverId = normalizeServerId(input.serverId, "malformed_descriptor")
  if (!isPlainRecord(input.raw) || !Array.isArray(input.raw.tools)) {
    throw new CodevalancheAgentMcpContractError(
      "malformed_descriptor",
      "tools/list result must contain a tools array",
    )
  }
  if (input.raw.tools.length > CODEVALANCHE_AGENT_MCP_LIMITS.maximumToolsPerServer) {
    throw new CodevalancheAgentMcpContractError("descriptor_too_large", "tool count exceeds product cap")
  }
  const catalogJson = snapshotJson(
    input.raw.tools,
    CODEVALANCHE_AGENT_MCP_LIMITS.maximumJsonDepth,
    "malformed_descriptor",
  ).json
  if (Buffer.byteLength(catalogJson, "utf8") > CODEVALANCHE_AGENT_MCP_LIMITS.maximumCatalogBytes) {
    throw new CodevalancheAgentMcpContractError("descriptor_too_large", "tool catalog exceeds product byte cap")
  }

  const names = new Set<string>()
  const estimateTokens = input.estimateTokens ?? estimateCodevalancheAgentMcpTokens
  const descriptors = input.raw.tools.map((rawTool, index) => {
    if (!isPlainRecord(rawTool)) {
      throw new CodevalancheAgentMcpContractError("malformed_descriptor", `tool ${index} must be an object`)
    }
    const unsupported = Object.keys(rawTool).filter((key) => !TOOL_KEYS.has(key))
    if (unsupported.length > 0) {
      throw new CodevalancheAgentMcpContractError(
        "malformed_descriptor",
        `tool ${index} contains unsupported field ${unsupported[0]}`,
      )
    }
    const descriptorSnapshot = snapshotJson(
      rawTool,
      CODEVALANCHE_AGENT_MCP_LIMITS.maximumJsonDepth,
      "malformed_descriptor",
    )
    if (Buffer.byteLength(descriptorSnapshot.json, "utf8") > CODEVALANCHE_AGENT_MCP_LIMITS.maximumDescriptorBytes) {
      throw new CodevalancheAgentMcpContractError("descriptor_too_large", `tool ${index} exceeds descriptor cap`)
    }

    const name = normalizeToolName(rawTool.name, `tool ${index}`)
    if (names.has(name)) {
      throw new CodevalancheAgentMcpContractError(
        "duplicate_tool_identity",
        `server ${serverId} returned duplicate tool ${name}`,
      )
    }
    names.add(name)
    const title = normalizeOptionalBoundedString(rawTool.title, "title", name)
    const description = normalizeOptionalBoundedString(rawTool.description, "description", name) ?? ""
    const inputSchema = snapshotSchema(rawTool.inputSchema, name, "inputSchema", estimateTokens)
    const outputSchema = rawTool.outputSchema === undefined
      ? undefined
      : snapshotSchema(rawTool.outputSchema, name, "outputSchema", estimateTokens)
    const annotations = rawTool.annotations === undefined
      ? undefined
      : snapshotOptionalObject(rawTool.annotations, name, "annotations", estimateTokens)
    const taskSupport = readTaskSupport(rawTool.execution, name)
    const schemaRevision = hashCodevalancheAgentMcpValue({
      serverId,
      toolName: name,
      ...(title === undefined ? {} : { title }),
      description,
      inputSchema,
      ...(outputSchema === undefined ? {} : { outputSchema }),
      ...(annotations === undefined ? {} : { annotations }),
      taskSupport,
    })
    return Object.freeze({
      identity: Object.freeze({ serverId, toolName: name, schemaRevision }),
      ...(title === undefined ? {} : { title }),
      description,
      inputSchema,
      ...(outputSchema === undefined ? {} : { outputSchema }),
      ...(annotations === undefined ? {} : { annotations }),
      taskSupport,
      authority: "untrusted_hint_only" as const,
    })
  })
  return Object.freeze(descriptors)
}

export function normalizeCodevalancheAgentMcpSearchInput(input: unknown): CodevalancheAgentMcpSearchInput {
  const raw = requireClosedRecord(input, SEARCH_INPUT_KEYS, "MCP search input")
  const query = typeof raw.query === "string" ? raw.query.trim() : ""
  if (query.length === 0 || query.length > CODEVALANCHE_AGENT_MCP_LIMITS.maximumSearchQueryChars) {
    throw new CodevalancheAgentMcpContractError(
      "invalid_input",
      `MCP search query must contain 1-${CODEVALANCHE_AGENT_MCP_LIMITS.maximumSearchQueryChars} characters`,
    )
  }
  const serverId = raw.serverId === undefined ? undefined : normalizeServerId(raw.serverId, "invalid_input")
  const limit = raw.limit === undefined ? 10 : raw.limit
  if (!Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > CODEVALANCHE_AGENT_MCP_LIMITS.maximumSearchResults) {
    throw new CodevalancheAgentMcpContractError(
      "invalid_input",
      `MCP search limit must be an integer from 1 through ${CODEVALANCHE_AGENT_MCP_LIMITS.maximumSearchResults}`,
    )
  }
  return Object.freeze({ query, ...(serverId === undefined ? {} : { serverId }), limit: Number(limit) })
}

export function normalizeCodevalancheAgentMcpArguments(input: unknown): Readonly<Record<string, unknown>> {
  if (!isPlainRecord(input)) {
    throw new CodevalancheAgentMcpContractError("invalid_input", "MCP arguments must be a JSON object")
  }
  const snapshot = snapshotJson(
    input,
    CODEVALANCHE_AGENT_MCP_LIMITS.maximumJsonDepth,
    "invalid_input",
  )
  if (Buffer.byteLength(snapshot.json, "utf8") > CODEVALANCHE_AGENT_MCP_LIMITS.maximumArgumentsBytes) {
    throw new CodevalancheAgentMcpContractError("invalid_input", "MCP arguments exceed product byte cap")
  }
  return deepFreezeJson(JSON.parse(snapshot.json)) as Readonly<Record<string, unknown>>
}

export function normalizeCodevalancheAgentMcpCallInput(input: unknown): CodevalancheAgentMcpCallInput {
  const raw = requireClosedRecord(input, CALL_INPUT_KEYS, "MCP call input")
  const serverId = normalizeServerId(raw.serverId, "invalid_input")
  const toolName = normalizeToolName(raw.toolName, "MCP call")
  if (typeof raw.schemaRevision !== "string" || !/^[a-f0-9]{64}$/.test(raw.schemaRevision)) {
    throw new CodevalancheAgentMcpContractError("invalid_input", "MCP schemaRevision must be a SHA-256 hex digest")
  }
  if (
    typeof raw.discoveryLeaseId !== "string"
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,255}$/.test(raw.discoveryLeaseId)
  ) {
    throw new CodevalancheAgentMcpContractError("invalid_input", "MCP discoveryLeaseId is invalid")
  }
  const args = normalizeCodevalancheAgentMcpArguments(raw.arguments)
  return Object.freeze({
    serverId,
    toolName,
    schemaRevision: raw.schemaRevision,
    discoveryLeaseId: raw.discoveryLeaseId,
    arguments: args,
    argumentsSha256: hashCodevalancheAgentMcpValue(args),
  })
}

export function readCodevalancheAgentMcpCallInput(input: unknown): CodevalancheAgentMcpCallInput {
  if (isPlainRecord(input) && Object.prototype.hasOwnProperty.call(input, "argumentsSha256")) {
    const { argumentsSha256, ...raw } = input
    const normalized = normalizeCodevalancheAgentMcpCallInput(raw)
    if (argumentsSha256 !== normalized.argumentsSha256) {
      throw new CodevalancheAgentMcpContractError("invalid_input", "MCP argumentsSha256 does not match arguments")
    }
    return normalized
  }
  return normalizeCodevalancheAgentMcpCallInput(input)
}

export function projectCodevalancheAgentMcpToolResult(raw: unknown): unknown {
  if (!isPlainRecord(raw)) {
    throw new CodevalancheAgentMcpContractError("malformed_result", "MCP tool result must be an object")
  }
  const unsupported = Object.keys(raw).filter((key) => !RESULT_KEYS.has(key))
  if (unsupported.length > 0) {
    throw new CodevalancheAgentMcpContractError(
      "malformed_result",
      `MCP tool result contains unsupported field ${unsupported[0]}`,
    )
  }
  const snapshot = snapshotJson(raw, CODEVALANCHE_AGENT_MCP_LIMITS.maximumJsonDepth, "malformed_result")
  if (Buffer.byteLength(snapshot.json, "utf8") > CODEVALANCHE_AGENT_MCP_LIMITS.maximumResultBytes) {
    throw new CodevalancheAgentMcpContractError("result_too_large", "MCP tool result exceeds product byte cap")
  }
  const redacted = redactCodevalancheAgentMcpValue(JSON.parse(snapshot.json))
  return deepFreezeJson(JSON.parse(canonicalizeCodevalancheAgentMcpJson(redacted)))
}

export function projectCodevalancheAgentMcpDiagnostic(value: unknown): unknown {
  const redacted = redactCodevalancheAgentMcpValue(value)
  let json: string
  try {
    json = canonicalizeCodevalancheAgentMcpJson(redacted)
  } catch {
    json = JSON.stringify("[UNSERIALIZABLE]")
  }
  const cap = CODEVALANCHE_AGENT_MCP_LIMITS.maximumDiagnosticBytes
  if (Buffer.byteLength(json, "utf8") <= cap) return deepFreezeJson(JSON.parse(json))

  let low = 0
  let high = json.length
  let best = ""
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    const candidate = JSON.stringify({ truncated: true, preview: json.slice(0, middle) })
    if (Buffer.byteLength(candidate, "utf8") <= cap) {
      best = candidate
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return deepFreezeJson(JSON.parse(best || JSON.stringify({ truncated: true, preview: "" })))
}

function redactCodevalancheAgentMcpValue(value: unknown): unknown {
  const seen = new WeakSet<object>()
  let visitedNodes = 0
  const visit = (current: unknown, depth: number): unknown => {
    if (depth > CODEVALANCHE_AGENT_MCP_LIMITS.maximumJsonDepth) return "[DEPTH_LIMIT]"
    visitedNodes += 1
    if (visitedNodes > CODEVALANCHE_AGENT_MCP_LIMITS.maximumDiagnosticNodes) return "[NODE_LIMIT]"
    if (typeof current === "string") return redactString(current)
    if (current === null || typeof current !== "object") return current
    if (seen.has(current)) return "[CIRCULAR]"
    seen.add(current)
    if (Array.isArray(current)) {
      const output = current.map((child) => visit(child, depth + 1))
      seen.delete(current)
      return output
    }
    const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const [key, child] of Object.entries(current)) {
      if (UNSAFE_JSON_KEYS.has(key)) continue
      output[key] = SECRET_KEY.test(key) ? "[REDACTED]" : visit(child, depth + 1)
    }
    seen.delete(current)
    return output
  }
  return visit(value, 0)
}

function snapshotSchema(
  value: unknown,
  toolName: string,
  field: string,
  estimateTokens: (value: unknown) => number,
): Readonly<Record<string, unknown>> {
  if (!isPlainRecord(value) || value.type !== "object") {
    throw new CodevalancheAgentMcpContractError(
      "malformed_descriptor",
      `tool ${toolName} ${field} must be an object schema`,
    )
  }
  return snapshotOptionalObject(value, toolName, field, estimateTokens)
}

function snapshotOptionalObject(
  value: unknown,
  toolName: string,
  field: string,
  estimateTokens: (value: unknown) => number,
): Readonly<Record<string, unknown>> {
  if (!isPlainRecord(value)) {
    throw new CodevalancheAgentMcpContractError("malformed_descriptor", `tool ${toolName} ${field} must be an object`)
  }
  const snapshot = snapshotJson(value, CODEVALANCHE_AGENT_MCP_LIMITS.maximumJsonDepth, "malformed_descriptor")
  if (Buffer.byteLength(snapshot.json, "utf8") > CODEVALANCHE_AGENT_MCP_LIMITS.maximumSchemaBytes) {
    throw new CodevalancheAgentMcpContractError("descriptor_too_large", `tool ${toolName} ${field} exceeds byte cap`)
  }
  const parsed = JSON.parse(snapshot.json) as Record<string, unknown>
  const tokens = estimateTokens(parsed)
  if (!Number.isFinite(tokens) || tokens < 0 || tokens > CODEVALANCHE_AGENT_MCP_LIMITS.maximumSchemaTokens) {
    throw new CodevalancheAgentMcpContractError(
      "schema_token_cap_exceeded",
      `tool ${toolName} ${field} exceeds token cap`,
    )
  }
  return deepFreezeJson(parsed)
}

function readTaskSupport(value: unknown, toolName: string): "forbidden" | "optional" | "required" {
  if (value === undefined) return "forbidden"
  if (!isPlainRecord(value) || Object.keys(value).some((key) => key !== "taskSupport")) {
    throw new CodevalancheAgentMcpContractError("malformed_descriptor", `tool ${toolName} execution is invalid`)
  }
  if (value.taskSupport === undefined) return "forbidden"
  if (value.taskSupport !== "forbidden" && value.taskSupport !== "optional" && value.taskSupport !== "required") {
    throw new CodevalancheAgentMcpContractError("malformed_descriptor", `tool ${toolName} taskSupport is invalid`)
  }
  return value.taskSupport
}

function normalizeOptionalBoundedString(
  value: unknown,
  field: string,
  toolName: string,
): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string") {
    throw new CodevalancheAgentMcpContractError("malformed_descriptor", `tool ${toolName} ${field} must be a string`)
  }
  if (Buffer.byteLength(value, "utf8") > CODEVALANCHE_AGENT_MCP_LIMITS.maximumDescriptionBytes) {
    throw new CodevalancheAgentMcpContractError("descriptor_too_large", `tool ${toolName} ${field} exceeds byte cap`)
  }
  return value
}

function normalizeServerId(
  value: unknown,
  code: CodevalancheAgentMcpContractErrorCode,
): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) {
    throw new CodevalancheAgentMcpContractError(code, "MCP serverId must be a stable 1-128 character identifier")
  }
  return value
}

function normalizeToolName(value: unknown, owner: string): string {
  if (
    typeof value !== "string"
    || value.length === 0
    || value.length > 128
    || [...value].some((character) => {
      const codePoint = character.codePointAt(0) ?? 0
      return codePoint <= 31 || codePoint === 127
    })
  ) {
    throw new CodevalancheAgentMcpContractError("malformed_descriptor", `${owner} has an invalid tool name`)
  }
  return value
}

function requireClosedRecord(value: unknown, keys: ReadonlySet<string>, owner: string): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw new CodevalancheAgentMcpContractError("invalid_input", `${owner} must be an object`)
  }
  const unsupported = Object.keys(value).filter((key) => !keys.has(key))
  if (unsupported.length > 0) {
    throw new CodevalancheAgentMcpContractError("invalid_input", `${owner} contains unknown field ${unsupported[0]}`)
  }
  return value
}

function snapshotJson(
  value: unknown,
  maximumDepth: number,
  code: CodevalancheAgentMcpContractErrorCode,
): Readonly<{ json: string }> {
  try {
    return Object.freeze({
      json: JSON.stringify(normalizeJson(value, 0, maximumDepth, new WeakSet<object>(), code)),
    })
  } catch (error) {
    if (error instanceof CodevalancheAgentMcpContractError) throw error
    throw new CodevalancheAgentMcpContractError(code, error instanceof Error ? error.message : "value is not JSON")
  }
}

function normalizeJson(
  value: unknown,
  depth: number,
  maximumDepth: number,
  seen: WeakSet<object>,
  code: CodevalancheAgentMcpContractErrorCode,
): unknown {
  if (depth > maximumDepth) {
    throw new CodevalancheAgentMcpContractError(code, "JSON depth exceeds product cap")
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonical JSON requires finite numbers")
    return value
  }
  if (typeof value !== "object") {
    if (value === undefined) throw new TypeError("canonical JSON cannot contain undefined")
    throw new TypeError("value is not canonical JSON")
  }
  if (seen.has(value)) throw new TypeError("canonical JSON cannot contain cycles")
  seen.add(value)
  if (Array.isArray(value)) {
    const output = value.map((child) => normalizeJson(child, depth + 1, maximumDepth, seen, code))
    seen.delete(value)
    return output
  }
  if (!isPlainRecord(value)) throw new TypeError("canonical JSON requires plain objects")
  const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const key of Object.keys(value).sort()) {
    if (UNSAFE_JSON_KEYS.has(key)) throw new TypeError(`canonical JSON forbids unsafe key ${key}`)
    output[key] = normalizeJson(value[key], depth + 1, maximumDepth, seen, code)
  }
  seen.delete(value)
  return output
}

function deepFreezeJson<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value
  for (const child of Object.values(value)) deepFreezeJson(child)
  return Object.freeze(value)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function estimateCodevalancheAgentMcpTokens(value: unknown): number {
  return Math.ceil(Buffer.byteLength(canonicalizeCodevalancheAgentMcpJson(value), "utf8") / 4)
}

function redactString(value: string): string {
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value)) return "[REDACTED]"
  let output = value.replace(PRIVATE_KEY, "[REDACTED]").replace(CREDENTIAL, "[REDACTED]")
  try {
    const url = new URL(output)
    if (url.username || url.password) {
      url.username = "[REDACTED]"
      url.password = "[REDACTED]"
    }
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_PARAMETER.test(key)) url.searchParams.set(key, "[REDACTED]")
    }
    output = url.toString()
  } catch {
    output = output.replace(/\b(https?:\/\/)[^/\s?#]+@/gi, "$1[REDACTED]@")
    output = output.replace(
      /([?&#](?:code|token|access_token|refresh_token|id_token|client_secret|code_verifier|api[-_]?key|password|secret|auth|authorization|cookie)=)[^&#\s]*/gi,
      "$1[REDACTED]",
    )
  }
  return output
}
