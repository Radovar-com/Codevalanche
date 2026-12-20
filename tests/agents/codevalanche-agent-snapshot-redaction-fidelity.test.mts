import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY, type CodevalancheAgentEvent, type CodevalancheAgentFsWriteFileSnapshot } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { sanitizeCodevalancheAgentFailureEvent, sanitizeCodevalancheAgentSnapshotForJson, sanitizeCodevalancheAgentProviderResultEvent } from "../../lib/agent/codevalancheAgentRunOwnerRedaction.ts"

test("AC5 U1: nested tool.failed error fields select diagnostic policy while output retains its own bytes", () => {
  const model = "TOKEN=getToken(); SECRET=settings.SECRET; API_KEY=process.env.TOKEN;"
  for (const [label, type] of [["SECRET=", ""], ["JWT_SECRET=", "RSA "], ["TOKEN= ", "EC "]]) {
    const raw = `${label}-----BEGIN ${type}PRIVATE KEY-----\nMIIEAC5NestedErrorBodyOnly\n-----END ${type}PRIVATE KEY-----\nRepair suffix.`
    const expected = `${label}[REDACTED]\nRepair suffix.`
    const event: CodevalancheAgentEvent = {
      v: 1, runId: "ac5-extra", seq: 42, ts: "2026-10-07T11:00:00Z", kind: "tool.failed", payloadV: 1,
      payload: { toolCallId: "ac5-tool", capabilityId: "external_agent.run", providerId: "fixture",
        error: { code: "native_error_fixture", message: raw, extra: { message: raw, array: [raw, { detail: raw }], codeLike: model, number: 401 } },
        output: { assistantMessage: model, details: { message: model } } },
    }
    const actual = sanitizeCodevalancheAgentProviderResultEvent(event)
    assert.deepEqual(actual, { ...event, payload: {
      ...(event.payload as Record<string, unknown>),
      error: { code: "native_error_fixture", message: expected, extra: { message: expected, array: [expected, { detail: expected }], codeLike: "TOKEN=[REDACTED]; SECRET=[REDACTED]; API_KEY=[REDACTED];", number: 401 } },
    } })
    assert.equal(JSON.stringify(actual).includes("MIIEAC5NestedErrorBodyOnly"), false)
    assert.equal(JSON.stringify(event).includes("MIIEAC5NestedErrorBodyOnly"), true, "new sanitization cannot mutate original evidence")
  }
})

test("S1: only explicit new failure fields select diagnostic policy, with event identity and unrelated payload bytes intact", () => {
  const base = { v: 1, runId: "s1-failure", seq: 42, ts: "2026-10-06T11:00:00Z", payloadV: 1 } as const
  const failed: CodevalancheAgentEvent = { ...base, kind: "run.failed", payload: { reason: "PASSWORD=hunter2 (rejected by server)" } }
  const actual = sanitizeCodevalancheAgentFailureEvent(failed)
  assert.deepEqual(actual, { ...failed, payload: { reason: "PASSWORD=[REDACTED] (rejected by server)" } })
  assert.equal((failed.payload as { reason: string }).reason, "PASSWORD=hunter2 (rejected by server)", "sanitizing a new event does not mutate prior evidence")
  for (const kind of ["tool.stdout", "tool.stderr", "evidence.added", "tool.requested", "tool.resolved"] as const) {
    const model: CodevalancheAgentEvent = { ...base, kind, payload: { error: { message: "PASSWORD=hunter2 (rejected by server)" }, content: "TOKEN=getToken(a,b)", diff: "-TOKEN=getToken();\n+TOKEN=getOtherToken();" } }
    assert.equal(sanitizeCodevalancheAgentFailureEvent(model), model, kind)
  }
})

test("R08 snapshot control: nonsecret source and snapshot metadata remain exact", () => {
  const snapshot = { relativePath: "src/settings.txt", existed: true, encoding: "utf8", previousContent: "PORT=3000\r\n// src/lib/value.ts 😀\r\n" } satisfies CodevalancheAgentFsWriteFileSnapshot
  assert.deepEqual(sanitizeCodevalancheAgentSnapshotForJson(snapshot), snapshot)
})







test("R08 D1: snapshot redaction retains assignment names spacing and nonsecret values", () => {
  const snapshot = { relativePath: "settings.txt", existed: true, encoding: "utf8", previousContent: "OPENAI_API_KEY  =  r08-false-value;\r\nTOKEN=another-false-value\r\nPORT=3000\r\n" } satisfies CodevalancheAgentFsWriteFileSnapshot
  const actual = sanitizeCodevalancheAgentSnapshotForJson(snapshot)
  assert.equal(actual.previousContent, "OPENAI_API_KEY  =  ***REDACTED***;\r\nTOKEN=***REDACTED***\r\nPORT=3000\r\n")
  assert.equal(actual.relativePath, snapshot.relativePath)
  assert.equal(actual.existed, true)
  assert.equal(actual.encoding, "utf8")
  assert.equal(snapshot.previousContent.includes("r08-false-value"), true, "redaction must not mutate the source snapshot")
})

test("R08 D1: resolved provider snapshot keeps event identity types and numeric fields", () => {
  const event: CodevalancheAgentEvent = {
    v: 1, runId: "r08-false-run", seq: 42, ts: "2026-10-03T07:00:00Z", kind: "tool.resolved", payloadV: 1,
    payload: { toolCallId: "r08-false-tool", capabilityId: CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id, providerId: "fixture", output: {
      relativePath: "settings.txt", bytesWritten: 12345, encoding: "utf8", snapshot: { relativePath: "settings.txt", existed: true, encoding: "utf8", previousContent: "PASSWORD=r08-false-password\nPORT=3000" },
    } },
  }
  const actual = JSON.parse(JSON.stringify(sanitizeCodevalancheAgentProviderResultEvent(event)))
  for (const key of ["v", "runId", "seq", "ts", "kind", "payloadV"] as const) assert.equal(actual[key], event[key])
  assert.equal(actual.payload.toolCallId, "r08-false-tool")
  assert.equal(actual.payload.capabilityId, CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id)
  assert.equal(actual.payload.output.bytesWritten, 12345)
  assert.equal(typeof actual.payload.output.bytesWritten, "number")
  assert.equal(actual.payload.output.snapshot.existed, true)
  assert.equal(actual.payload.output.snapshot.previousContent, "PASSWORD=***REDACTED***\nPORT=3000")
  assert.equal(JSON.stringify(actual).includes("r08-false-password"), false)
})
