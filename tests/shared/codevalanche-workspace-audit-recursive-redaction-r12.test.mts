import assert from "node:assert/strict"
import test from "node:test"

import { redactAuditMetadata } from "../../lib/observability/auditSinks.ts"

test("R12 redacts sensitive keys inside objects and array rows", () => {
  assert.deepEqual(redactAuditMetadata({
    nested: { token: "private", name: "x" },
    rows: [{ apiKey: "private", label: "safe" }],
  }), {
    nested: { token: "[REDACTED]", name: "x" },
    rows: [{ apiKey: "[REDACTED]", label: "safe" }],
  })
})

test("R12 preserves ordinary nested metadata and shared non-cyclic objects", () => {
  const shared = { name: "x" }
  assert.deepEqual(redactAuditMetadata({ left: shared, right: shared }), {
    left: { name: "x" }, right: { name: "x" },
  })
})

test("R12 marks cycles and never throws for a throwing getter", () => {
  const circular: Record<string, unknown> = { name: "x" }
  circular.self = circular
  assert.deepEqual(redactAuditMetadata(circular), { name: "x", self: "[CIRCULAR]" })

  const dangerous: Record<string, unknown> = {}
  Object.defineProperty(dangerous, "name", { enumerable: true, get() { throw new Error("blocked") } })
  assert.doesNotThrow(() => redactAuditMetadata(dangerous))
})

test("R12 truncates values below depth eight", () => {
  let nested: Record<string, unknown> = { name: "deep" }
  for (let depth = 0; depth < 9; depth++) nested = { next: nested }
  let result = redactAuditMetadata(nested) as Record<string, unknown>
  for (let depth = 0; depth < 8; depth++) result = result.next as Record<string, unknown>
  assert.equal(result.next, "[TRUNCATED]")
})
