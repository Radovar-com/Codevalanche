import assert from "node:assert/strict"
import test from "node:test"

import {
  classifyCodevalancheRuntimeEnvelope,
  compareRuntimeWireIntegers,
  incrementRuntimeWireInteger,
  parseCodevalancheRuntimeEnvelope,
  parseRuntimeWireInteger,
  type CodevalancheRuntimeEnvelope,
} from "../../lib/runtime/runtimeConvergenceWire.ts"

test("runtime wire integers are canonical bounded decimal strings", () => {
  assert.equal(parseRuntimeWireInteger("0", "generation"), "0")
  assert.equal(parseRuntimeWireInteger("90071992547409931234567890", "generation"),
    "90071992547409931234567890")
  assert.equal(parseRuntimeWireInteger("1".repeat(128), "generation"), "1".repeat(128))

  for (const value of ["", "00", "01", "+1", "-1", " 1", "1 ", "1.0", "1e3", 1, null, "1".repeat(129)]) {
    assert.throws(
      () => parseRuntimeWireInteger(value, "generation"),
      /codevalanche_runtime_wire_integer_invalid:generation/u,
    )
  }
})

test("runtime wire increment and compare never coerce through number or bigint", () => {
  const aboveSafe = parseRuntimeWireInteger("90071992547409931234567890", "seq")
  assert.equal(incrementRuntimeWireInteger(aboveSafe), "90071992547409931234567891")
  assert.equal(incrementRuntimeWireInteger(parseRuntimeWireInteger("0", "seq")), "1")
  assert.equal(incrementRuntimeWireInteger(parseRuntimeWireInteger("9", "seq")), "10")
  assert.equal(incrementRuntimeWireInteger(parseRuntimeWireInteger("999", "seq")), "1000")
  assert.equal(compareRuntimeWireIntegers(
    parseRuntimeWireInteger("90071992547409931234567890", "left"),
    parseRuntimeWireInteger("90071992547409931234567891", "right"),
  ), -1)
  assert.equal(compareRuntimeWireIntegers(
    parseRuntimeWireInteger("123456789012345678901", "left"),
    parseRuntimeWireInteger("99999999999999999999", "right"),
  ), 1)
  assert.equal(compareRuntimeWireIntegers(
    parseRuntimeWireInteger("42", "left"),
    parseRuntimeWireInteger("42", "right"),
  ), 0)
  assert.throws(
    () => incrementRuntimeWireInteger(parseRuntimeWireInteger("9".repeat(128), "seq")),
    /codevalanche_runtime_wire_integer_overflow/u,
  )
})

test("runtime envelope parser is closed canonical accessor-free and calls payload parser once", () => {
  let payloadCalls = 0
  const raw = envelopeRaw()
  const parsed = parseCodevalancheRuntimeEnvelope(raw, (payload) => {
    payloadCalls += 1
    assert.deepEqual(payload, { value: "ok" })
    return Object.freeze({ parsed: true })
  })

  assert.equal(payloadCalls, 1)
  assert.notEqual(parsed, raw)
  assert.equal(Object.isFrozen(parsed), true)
  assert.deepEqual(parsed, {
    schemaVersion: 1,
    ownerId: "workspace-agent-driver",
    runtimeInstanceId: "123e4567-e89b-42d3-a456-426614174000",
    generation: "90071992547409930",
    seq: "90071992547409931",
    occurredAt: "2030-07-17T00:00:00.000Z",
    payload: { parsed: true },
  })

  assert.throws(
    () => parseCodevalancheRuntimeEnvelope({ ...raw, extraAuthority: true }, (value) => value),
    /codevalanche_runtime_envelope_invalid/u,
  )
  assert.throws(
    () => parseCodevalancheRuntimeEnvelope({ ...raw, ownerId: " invalid" }, (value) => value),
    /codevalanche_runtime_envelope_invalid/u,
  )
  assert.throws(
    () => parseCodevalancheRuntimeEnvelope({
      ...raw,
      runtimeInstanceId: "123E4567-E89B-42D3-A456-426614174000",
    }, (value) => value),
    /codevalanche_runtime_envelope_invalid/u,
  )
  assert.throws(
    () => parseCodevalancheRuntimeEnvelope({ ...raw, occurredAt: "July 17, 2030" }, (value) => value),
    /codevalanche_runtime_envelope_invalid/u,
  )

  const accessor = envelopeRaw() as Record<string, unknown>
  Object.defineProperty(accessor, "seq", {
    enumerable: true,
    get: () => "1",
  })
  assert.throws(
    () => parseCodevalancheRuntimeEnvelope(accessor, (value) => value),
    /codevalanche_runtime_envelope_invalid/u,
  )

  assert.throws(
    () => parseCodevalancheRuntimeEnvelope(raw, () => {
      throw new Error("payload_invalid")
    }),
    /payload_invalid/u,
  )
})

test("runtime envelope fencing rejects foreign stale and future observations deterministically", () => {
  const current = parsedEnvelope()
  const expected = {
    ownerId: current.ownerId,
    runtimeInstanceId: current.runtimeInstanceId,
    generation: current.generation,
    seq: current.seq,
  }

  assert.equal(classifyCodevalancheRuntimeEnvelope(current, expected), "current")
  assert.equal(classifyCodevalancheRuntimeEnvelope({
    ...current,
    seq: parseRuntimeWireInteger("90071992547409930", "seq"),
  }, expected), "stale")
  assert.equal(classifyCodevalancheRuntimeEnvelope({
    ...current,
    seq: parseRuntimeWireInteger("90071992547409932", "seq"),
  }, expected), "future")
  assert.equal(classifyCodevalancheRuntimeEnvelope({
    ...current,
    generation: parseRuntimeWireInteger("90071992547409929", "generation"),
    seq: parseRuntimeWireInteger("99999999999999999", "seq"),
  }, expected), "stale")
  assert.equal(classifyCodevalancheRuntimeEnvelope({
    ...current,
    generation: parseRuntimeWireInteger("90071992547409931", "generation"),
    seq: parseRuntimeWireInteger("0", "seq"),
  }, expected), "future")
  assert.equal(classifyCodevalancheRuntimeEnvelope({
    ...current,
    ownerId: "provider-kernel",
  }, expected), "foreign")
  assert.equal(classifyCodevalancheRuntimeEnvelope({
    ...current,
    runtimeInstanceId: "123e4567-e89b-42d3-a456-426614174001",
  }, expected), "foreign")
})

function envelopeRaw(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    ownerId: "workspace-agent-driver",
    runtimeInstanceId: "123e4567-e89b-42d3-a456-426614174000",
    generation: "90071992547409930",
    seq: "90071992547409931",
    occurredAt: "2030-07-17T00:00:00.000Z",
    payload: { value: "ok" },
  }
}

function parsedEnvelope(): CodevalancheRuntimeEnvelope<Readonly<{ value: string }>> {
  return parseCodevalancheRuntimeEnvelope(envelopeRaw(), (payload) => {
    assert.ok(payload && typeof payload === "object" && !Array.isArray(payload))
    const value = (payload as Record<string, unknown>).value
    assert.equal(typeof value, "string")
    return Object.freeze({ value })
  })
}
