import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { resolveBrowserOperation } from "../../desktop/bridge/browser/dispatch.mjs"
import { buildCompanionRunCancelBody } from "../../desktop/bridge/policy.mjs"
import { prepareCodevalancheAgentRunCancel } from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { cancelRun } from "../../lib/generated/contracts/agent-actions/index.ts"

const fixture = JSON.parse(
  readFileSync(new URL("./stop-request-projection.json", import.meta.url), "utf8"),
)
const runId = fixture.runId
const expectedPath = "/api/codevalanche-desktop/agent/runs/" + encodeURIComponent(runId) + "/cancel"
const noopHeldAsks = { beginUrgent: () => () => {} }

function expand(value) {
  if (Array.isArray(value)) return value.map(expand)
  if (value && typeof value === "object") {
    if (typeof value.$repeat === "string" && typeof value.$count === "number") {
      return value.$repeat.repeat(value.$count)
    }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]))
  }
  return value
}

function prepareClient(command) {
  const prepared = prepareCodevalancheAgentRunCancel({ runId, ...command }, 1_000, noopHeldAsks)
  try {
    return prepared
  } finally {
    prepared.release()
  }
}

function checkBrowser(payload) {
  return resolveBrowserOperation({
    operationId: "runs.cancel",
    params: { runId },
    payload,
  })
}

test("Studio Stop client emits the exact shared wire payloads and preserves normalization", () => {
  assert.equal(fixture.clientCases.length, 9)
  for (const entry of fixture.clientCases) {
    const command = expand(entry.command)
    if (entry.wire === null) {
      assert.throws(
        () => prepareClient(command),
        { name: "TypeError", message: entry.clientError },
        entry.id,
      )
      continue
    }
    const expectedWire = expand(entry.wire)
    const prepared = prepareClient(command)
    assert.equal(prepared.path, expectedPath, entry.id)
    assert.equal(prepared.init.method, "POST", entry.id)
    const emitted = JSON.parse(prepared.init.body)
    assert.deepEqual(emitted, expectedWire, entry.id)

    const browser = checkBrowser(emitted)
    assert.equal(browser.ok, entry.browserOk, entry.id)
    if (browser.ok) {
      assert.equal(browser.path, expectedPath, entry.id)
      assert.equal(browser.method, "POST", entry.id)
      assert.deepEqual(browser.body, expectedWire, entry.id)
    } else {
      assert.equal(browser.reason, "browser_operation_payload_invalid", entry.id)
    }
  }

  // Non-finite pressedAtMs values are dropped rather than serialized as invalid strings.
  for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const prepared = prepareClient({ requestId: "req_non_finite", pressedAtMs: nonFinite })
    assert.deepEqual(JSON.parse(prepared.init.body), {
      id: "req_non_finite",
      reason: "user",
      autoCancelIfSafe: true,
    })
  }

  // Omitted requestId mints a browser-valid req_cancel_* identifier.
  const minted = JSON.parse(prepareClient({}).init.body)
  assert.match(minted.id, /^req_cancel_/u)
  assert.equal(minted.reason, "user")
  assert.equal(minted.autoCancelIfSafe, true)
  assert.equal(checkBrowser(minted).ok, true)
})

test("Companion bridge normalizes legacy phone Stop bodies into native-accepted wire payloads", () => {
  assert.equal(fixture.companionCases.length, 2)
  for (const entry of fixture.companionCases) {
    const built = buildCompanionRunCancelBody(expand(entry.raw))
    assert.equal(built.ok, true, entry.id)
    assert.deepEqual(built.body, expand(entry.wire), entry.id)
    assert.throws(
      () => cancelRun.prepare(runId, built.body),
      { name: "TypeError", message: entry.studioPrepareError },
      entry.id,
    )
    const browser = checkBrowser(built.body)
    assert.equal(browser.ok, entry.browserOk, entry.id)
    if (browser.ok) assert.deepEqual(browser.body, built.body, entry.id)
  }
})

test("Shared wire matrix records agreement and observable differences across Studio and browser bridge", () => {
  assert.equal(fixture.wireCases.length, 18)
  for (const entry of fixture.wireCases) {
    const wire = expand(entry.wire)
    if (entry.studioPrepare === "ok") {
      const prepared = cancelRun.prepare(runId, wire)
      assert.equal(prepared.path, expectedPath, entry.id)
      assert.equal(prepared.method, "POST", entry.id)
      assert.deepEqual(JSON.parse(prepared.body), wire, entry.id)
    } else {
      assert.throws(
        () => cancelRun.prepare(runId, wire),
        { name: "TypeError", message: entry.studioPrepare },
        entry.id,
      )
    }
    const browser = checkBrowser(wire)
    assert.equal(browser.ok, entry.browserOk, entry.id)
    if (browser.ok) {
      assert.deepEqual(browser.body, wire, entry.id)
    } else {
      assert.equal(browser.reason, "browser_operation_payload_invalid", entry.id)
    }
  }
})

test("Mathematically integral JSON floats normalize to the same viewSeq in JS as in Rust", () => {
  assert.equal(fixture.rawNumberCases.length, 3)
  for (const entry of fixture.rawNumberCases) {
    const parsed = JSON.parse(entry.rawJson)
    assert.equal(parsed.viewSeq, entry.expectedSeq, entry.id)
    const prepared = cancelRun.prepare(runId, parsed)
    assert.equal(JSON.parse(prepared.body).viewSeq, entry.expectedSeq, entry.id)
    const browser = checkBrowser(parsed)
    assert.equal(browser.ok, true, entry.id)
    assert.equal(browser.body.viewSeq, entry.expectedSeq, entry.id)
  }
})
