import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_AGENT_MCP_LIMITS,
  CodevalancheAgentMcpContractError,
  canonicalizeCodevalancheAgentMcpJson,
  hashCodevalancheAgentMcpValue,
  normalizeCodevalancheAgentMcpArguments,
  normalizeCodevalancheAgentMcpCallInput,
  normalizeCodevalancheAgentMcpSearchInput,
  projectCodevalancheAgentMcpDiagnostic,
  projectCodevalancheAgentMcpToolList,
  projectCodevalancheAgentMcpToolResult,
} from "../../lib/agent/codevalancheAgentMcpContracts.ts"

const BASE_TOOL = {
  name: "search_docs",
  title: "Search docs",
  description: "Search the configured documentation source.",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  },
  annotations: { readOnlyHint: true },
  execution: { taskSupport: "forbidden" },
}

test("MCP canonical JSON and hashes are order-independent and reject non-JSON authority", () => {
  assert.equal(
    canonicalizeCodevalancheAgentMcpJson({ z: 1, a: { y: true, x: null } }),
    '{"a":{"x":null,"y":true},"z":1}',
  )
  assert.equal(
    hashCodevalancheAgentMcpValue({ b: 2, a: 1 }),
    hashCodevalancheAgentMcpValue({ a: 1, b: 2 }),
  )
  assert.throws(() => canonicalizeCodevalancheAgentMcpJson({ value: Number.NaN }), /finite numbers/)
  assert.throws(() => canonicalizeCodevalancheAgentMcpJson({ value: undefined }), /undefined/)
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  assert.throws(() => canonicalizeCodevalancheAgentMcpJson(cyclic), /cycles/)
})

test("MCP tool descriptors receive immutable exact identities and untrusted hints grant nothing", () => {
  const descriptors = projectCodevalancheAgentMcpToolList({
    serverId: "docs",
    raw: { tools: [{
      ...BASE_TOOL,
      outputSchema: { type: "object", properties: { answer: { type: "string" } } },
      icons: [{ src: "https://mcp.example.com/icon.png" }],
      _meta: { token: "must-not-project" },
    }] },
  })

  assert.equal(descriptors.length, 1)
  const descriptor = descriptors[0]!
  assert.equal(descriptor.identity.serverId, "docs")
  assert.equal(descriptor.identity.toolName, "search_docs")
  assert.match(descriptor.identity.schemaRevision, /^[a-f0-9]{64}$/)
  assert.equal(descriptor.taskSupport, "forbidden")
  assert.equal(descriptor.annotations?.readOnlyHint, true)
  assert.equal(descriptor.authority, "untrusted_hint_only")
  assert.equal("_meta" in descriptor, false)
  assert.equal("icons" in descriptor, false)
  assert.equal(Object.isFrozen(descriptor), true)
  assert.equal(Object.isFrozen(descriptor.inputSchema), true)

  const changed = projectCodevalancheAgentMcpToolList({
    serverId: "docs",
    raw: { tools: [{ ...BASE_TOOL, inputSchema: { type: "object", properties: {} } }] },
  })[0]!
  assert.notEqual(changed.identity.schemaRevision, descriptor.identity.schemaRevision)
})

test("MCP tool catalog validation is atomic, duplicate-safe, depth-bounded, and byte/token-capped", () => {
  assertMcpCode(
    () => projectCodevalancheAgentMcpToolList({
      serverId: "docs",
      raw: { tools: [BASE_TOOL, BASE_TOOL] },
    }),
    "duplicate_tool_identity",
  )
  assertMcpCode(
    () => projectCodevalancheAgentMcpToolList({
      serverId: "docs",
      raw: { tools: Array.from(
        { length: CODEVALANCHE_AGENT_MCP_LIMITS.maximumToolsPerServer + 1 },
        (_, index) => ({ ...BASE_TOOL, name: `tool_${index}` }),
      ) },
    }),
    "descriptor_too_large",
  )
  assertMcpCode(
    () => projectCodevalancheAgentMcpToolList({
      serverId: "docs",
      raw: { tools: [{ ...BASE_TOOL, description: "x".repeat(CODEVALANCHE_AGENT_MCP_LIMITS.maximumDescriptionBytes + 1) }] },
    }),
    "descriptor_too_large",
  )

  let tooDeep: Record<string, unknown> = { leaf: true }
  for (let index = 0; index <= CODEVALANCHE_AGENT_MCP_LIMITS.maximumJsonDepth; index += 1) {
    tooDeep = { child: tooDeep }
  }
  assertMcpCode(
    () => projectCodevalancheAgentMcpToolList({
      serverId: "docs",
      raw: { tools: [{ ...BASE_TOOL, inputSchema: { type: "object", properties: tooDeep } }] },
    }),
    "malformed_descriptor",
  )
  assertMcpCode(
    () => projectCodevalancheAgentMcpToolList({
      serverId: "docs",
      raw: { tools: [BASE_TOOL] },
      estimateTokens: () => CODEVALANCHE_AGENT_MCP_LIMITS.maximumSchemaTokens + 1,
    }),
    "schema_token_cap_exceeded",
  )
})

test("MCP generic search and call inputs are closed, bounded, and argument-hash bound", () => {
  assert.deepEqual(normalizeCodevalancheAgentMcpSearchInput({ query: "  docs auth  ", limit: 8 }), {
    query: "docs auth",
    limit: 8,
  })
  assertMcpCode(
    () => normalizeCodevalancheAgentMcpSearchInput({ query: "docs", limit: 8, endpoint: "https://evil.invalid" }),
    "invalid_input",
  )

  const call = normalizeCodevalancheAgentMcpCallInput({
    serverId: "docs",
    toolName: "search_docs",
    schemaRevision: "a".repeat(64),
    discoveryLeaseId: "lease_0123456789abcdef",
    arguments: { query: "Codevalanche" },
  })
  assert.equal(call.argumentsSha256, hashCodevalancheAgentMcpValue({ query: "Codevalanche" }))
  assert.equal(Object.isFrozen(call.arguments), true)
  assertMcpCode(
    () => normalizeCodevalancheAgentMcpCallInput({ ...call, argumentsSha256: "caller-controlled" }),
    "invalid_input",
  )
})

test("MCP standalone arguments enforce the existing JSON boundary and return an immutable snapshot", () => {
  const normalized = normalizeCodevalancheAgentMcpArguments({ query: "Codevalanche", nested: { page: 2 } })
  assert.deepEqual(normalized, { nested: { page: 2 }, query: "Codevalanche" })
  assert.equal(Object.isFrozen(normalized), true)
  assert.equal(Object.isFrozen(normalized.nested), true)

  assertMcpCode(() => normalizeCodevalancheAgentMcpArguments([]), "invalid_input")
  assertMcpCode(
    () => normalizeCodevalancheAgentMcpArguments({ payload: "x".repeat(CODEVALANCHE_AGENT_MCP_LIMITS.maximumArgumentsBytes) }),
    "invalid_input",
  )

  let tooDeep: Record<string, unknown> = { leaf: true }
  for (let index = 0; index <= CODEVALANCHE_AGENT_MCP_LIMITS.maximumJsonDepth; index += 1) {
    tooDeep = { child: tooDeep }
  }
  assertMcpCode(() => normalizeCodevalancheAgentMcpArguments(tooDeep), "invalid_input")

  const unsafe = JSON.parse('{"safe":true,"__proto__":{"polluted":true}}')
  assertMcpCode(() => normalizeCodevalancheAgentMcpArguments(unsafe), "invalid_input")
  assert.equal(({} as { polluted?: boolean }).polluted, undefined)
})

test("MCP tool results are JSON-only, bounded, deeply frozen, and recursively redacted", () => {
  const result = projectCodevalancheAgentMcpToolResult({
    content: [{
      type: "text",
      text: "Bearer abcdefghijklmnop and https://example.com/?token=raw-secret",
    }],
    structuredContent: {
      password: "raw-password",
      nested: { authorization: "Basic dXNlcjpwYXNz" },
      key: "-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----",
    },
    isError: false,
  }) as Record<string, unknown>
  const serialized = JSON.stringify(result)

  assert.doesNotMatch(serialized, /abcdefghijklmnop|raw-secret|raw-password|dXNlcjpwYXNz|BEGIN PRIVATE KEY/)
  assert.match(serialized, /REDACTED/)
  assert.equal(Object.isFrozen(result), true)
  assert.equal(Object.isFrozen(result.structuredContent), true)

  assertMcpCode(
    () => projectCodevalancheAgentMcpToolResult({ content: [{ type: "text", text: "x".repeat(CODEVALANCHE_AGENT_MCP_LIMITS.maximumResultBytes) }] }),
    "result_too_large",
  )
})

test("MCP diagnostics remain redacted and under their exact byte ceiling", () => {
  const projected = projectCodevalancheAgentMcpDiagnostic(
    { token: "secret", detail: "x".repeat(CODEVALANCHE_AGENT_MCP_LIMITS.maximumDiagnosticBytes) },
  )
  const bytes = Buffer.byteLength(JSON.stringify(projected), "utf8")
  assert.ok(bytes <= CODEVALANCHE_AGENT_MCP_LIMITS.maximumDiagnosticBytes)
  assert.doesNotMatch(JSON.stringify(projected), /secret/)
})

test("MCP diagnostic redaction terminates at the product depth boundary", () => {
  let nested: Record<string, unknown> = { token: "secret" }
  for (let index = 0; index < CODEVALANCHE_AGENT_MCP_LIMITS.maximumJsonDepth + 8; index += 1) {
    nested = { child: nested }
  }
  const projected = projectCodevalancheAgentMcpDiagnostic(nested)
  assert.match(JSON.stringify(projected), /\[DEPTH_LIMIT\]/)
  assert.doesNotMatch(JSON.stringify(projected), /secret/)
})

function assertMcpCode(action: () => unknown, expectedCode: string): void {
  assert.throws(action, (error: unknown) => {
    assert.equal(error instanceof CodevalancheAgentMcpContractError, true)
    assert.equal((error as CodevalancheAgentMcpContractError).code, expectedCode)
    return true
  })
}
