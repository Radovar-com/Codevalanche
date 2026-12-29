import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { studioRequest, type StudioRequestInit } from "../../lib/client-runtime/studioRequest.ts"
import { codevalancheRoutePath } from "../../lib/generated/contracts/workspace-routes/index.ts"
import { automationInputs } from "../../lib/generated/contracts/workspace-routes/automation-reads.ts"
import * as readers from "../../lib/desktop/readAutomationReplies.ts"
import { automationReadsOutput, renderAutomationReads } from "../../scripts/contracts/generate-automation-reads.mjs"

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const source = read("app/studio/_components/codevalancheStudioAutomationsData.ts")
const segment = (first: string, last: string) => {
  const start = source.indexOf(first)
  const end = source.indexOf(last, start)
  assert.ok(start >= 0 && end > start)
  return source.slice(start, end).replaceAll("export ", "")
}
const client = [
  segment("const CODEVALANCHE_STUDIO_AUTOMATION_UNREACHABLE =", "export async function fetchCodevalancheStudioAutomations("),
  segment("export async function createCodevalancheStudioAutomation(", "export type CodevalancheStudioAutomationErrorOperation"),
  segment("export async function deleteCodevalancheStudioAutomation(", "export async function fetchCodevalancheStudioAutomationSchedulerHealth("),
].join("\n")
const scope = { workspaceRoot: "/project", workspaceId: "w" }
const target = { ...scope, automationId: "a" }
const current = { ...target, runId: "current" }
const draft = { ...scope, name: "First", instructions: "Review", modelId: "", connectionId: null, trigger: { type: "manual" } }
const at = "2026-01-02T00:00:00Z"
const automation = { ...draft, id: "a", slug: "first", description: "", enabled: true, revision: 1, createdAt: at, updatedAt: at,
  harnessId: null, reasoningEffort: null, kind: "agent", executionLocality: "local", runMode: "local",
  retryPolicy: { strategy: "none", maxAttempts: 1, baseDelayMs: 1000, maxDelayMs: 1000, retryCanceled: false },
  misfirePolicy: "skip", cooldown: { enabled: false, afterConsecutiveFailures: 2, cooldownMs: 60000 }, nativePermission: null }
const saved = { ok: true, automation }
const edit = { ...target, patch: { enabled: true } }
const started = { ok: true, runId: "new", conversationId: "thread" }
const cancelled = { ok: true, runId: "current" }
const retry = { ...started, attempt: 2 }

function service(body: unknown, status = 200) {
  const calls: { method: string | undefined; url: string; timeout: number | null | undefined; body?: unknown }[] = []
  const ports = {
    ...readers, codevalancheRoutePath, automationInputs,
    studioRequest: (url: string, init: StudioRequestInit) => studioRequest(url, { ...init,
      fetchImpl: async (target, options) => {
        calls.push({ method: options?.method, url: String(target), timeout: init.timeoutMs,
          body: typeof options?.body === "string" ? JSON.parse(options.body) : undefined })
        if (!status) throw Error("offline")
        return body === undefined ? new Response("{") : Response.json(body, { status })
      } }),
  }
  const names = "{ create:createCodevalancheStudioAutomation, edit:updateCodevalancheStudioAutomation, remove:deleteCodevalancheStudioAutomation," +
    " start:runCodevalancheStudioAutomationNow, cancel:cancelCodevalancheStudioAutomationRun, retry:retryCodevalancheStudioAutomationRun }"
  const api = Function(...Object.keys(ports), stripTypeScriptTypes(client) + "\nreturn " + names)(...Object.values(ports))
  return { ...api, calls }
}

const cases = [
  ["create", draft, saved, "POST", "", draft],
  ["edit", edit, saved, "PATCH", "/a", { ...scope, enabled: true }],
  ["remove", target, { ok: true }, "DELETE", "/a?workspaceRoot=%2Fproject&workspaceId=w", undefined],
  ["start", target, started, "POST", "/a/run", scope],
  ["cancel", current, cancelled, "POST", "/a/cancel", { ...scope, runId: "current" }],
  ["retry", current, retry, "POST", "/a/retry", { ...scope, runId: "current", useLatestDefinition: false }],
] as const

test("automation writes send the same six requests once each and wait for the receipt", async () => {
  for (const [action, input, receipt, method, suffix, body] of cases) {
    const server = service(receipt)
    assert.equal((await server[action](input)).ok, true, action)
    assert.deepEqual(server.calls, [{ method, url: "/api/codevalanche-desktop/automations" + suffix, timeout: null, body }])
  }
})

test("automation writes cannot turn a failed HTTP response or contradictory envelope into success", async () => {
  for (const [action, input, receipt] of cases) {
    const server = service(receipt, 503)
    assert.equal((await server[action](input)).ok, false, action)
    assert.equal(server.calls.length, 1)
    assert.equal((await service({ ...receipt, error: "refused" })[action](input)).ok, false, action)
    assert.equal((await service({ ...receipt, code: "busy" })[action](input)).ok, false, action)
    for (const extra of [{ errorCode: "failed" }, { errorInfo: {} }, { statusCode: 503 }, { status: "failed" }]) {
      assert.equal((await service({ ...receipt, ...extra })[action](input)).ok, false, action)
    }
    assert.deepEqual(await service({ ok: false, error: "stale_run_id" }, 409)[action](input), { ok: false, error: "stale_run_id" })
    assert.deepEqual(await service(undefined)[action](input), { ok: false, error: "invalid_response_200" })
    assert.deepEqual(await service(null, 0)[action](input), { ok: false, error: "automation_request_unreachable" })
  }
})

test("automation save checks the updated automation and explicitly requested enabled flag", async () => {
  for (const receipt of [{ ok: true }, { ...saved, automation: null }, ...[
    { workspaceId: "" }, { trigger: false }, { enabled: false },
  ].map(patch => ({ ok: true, automation: { ...automation, ...patch } }))]) {
    assert.equal((await service(receipt).create(draft)).ok, false)
    assert.equal((await service(receipt).edit(edit)).ok, false)
  }
  assert.equal((await service(saved).edit({ ...edit, automationId: "other" })).ok, false)
  // The engine answers with the registered spelling of the folder: the save happened.
  const moved = { ok: true, automation: { ...automation, workspaceRoot: "/moved" } }
  assert.equal((await service(moved).create(draft)).ok, true)
  assert.equal((await service(moved).edit(edit)).ok, true)
  const disabled = service({ ok: true, automation: { ...automation, enabled: false } })
  assert.equal((await disabled.create({ ...draft, enabled: false })).ok, true)
  assert.equal((await disabled.edit({ ...target, patch: { enabled: false } })).ok, true)
  assert.equal((await service(saved).remove(target)).ok, false)
})

test("manual runs distinguish a local check, a new run, and acceptance or refusal of a change", async () => {
  const decide = (allow: boolean) => ({ ...target, changeDecision: { id: current.runId, allow } })
  assert.deepEqual(await service({ ...started, conversationId: null }).start(target), { ok: true, runId: "new" })
  for (const changeCheck of ["changed", "unchanged", "unavailable"]) {
    assert.equal((await service({ ok: true, runId: "new", changeCheck }).start(target)).ok, true)
  }
  for (const receipt of [{ ok: true }, { ...started, runId: "" }, { ...started, conversationId: false },
    { ok: true, runId: "new", changeCheck: "unknown" }, { ...started, attempt: 1 }]) {
    assert.equal((await service(receipt).start(target)).ok, false)
  }
  assert.equal((await service(cancelled).start(decide(false))).ok, true)
  assert.equal((await service({ ...cancelled, runId: "other" }).start(decide(false))).ok, false)
  assert.equal((await service({ ...started, attempt: 1 }).start(decide(true))).ok, true)
  assert.equal((await service(started).start(decide(true))).ok, false)
  assert.equal((await service({ ...started, attempt: 1, runId: current.runId }).start(decide(true))).ok, false)
})

test("cancel confirms the same run and retry confirms a different run with a later attempt", async () => {
  for (const alreadyRequested of [true, false]) {
    assert.equal((await service({ ...cancelled, alreadyRequested }).cancel(current)).ok, true)
  }
  for (const receipt of [{ ok: true }, { ...cancelled, alreadyRequested: 1 }, { ...cancelled, runId: "other" }, started]) {
    assert.equal((await service(receipt).cancel(current)).ok, false)
  }
  assert.equal((await service({ ...retry, conversationId: null }).retry(current)).ok, true)
  for (const receipt of [started, { ...retry, attempt: 1 }, { ...retry, attempt: 2.5 }, { ...retry, runId: current.runId }]) {
    assert.equal((await service(receipt).retry(current)).ok, false)
  }
})

test("automation write receipts follow the Rust route and the two runtime owners", () => {
  const expected = read(automationReadsOutput)
  assert.equal(renderAutomationReads(read), expected)
  const change = (key: string, value: string) => renderAutomationReads((file: string) => read(file).replaceAll(key, value))
  for (const key of ['automation: (&a).into()', 'automation: (&edited).into()', 'Reply::Delete(reply::Deleted { ok: Flag })',
    'result.without_attempt()', 'accepted.conversation_id.map', 'run_id: token.into()', 'check: check.into()',
    'already_requested: Some(already)', 'self.cancel(&r.context, &w, id, run, r.now_ms)', 'self.decide_change(&r.context, &w, id, decision, r.now_ms)',
    'Self(row.public_view())', 'Self(run["attempt"].clone())', 'error: error.wire_error()', 'already_requested: None']) {
    assert.throws(() => change(key, "missing"), /Automation read contract/u, key)
  }
  assert.notEqual(change("const SUCCESS: u16 = 200", "const SUCCESS: u16 = 201"), expected)
  for (const key of ['"automation"', '"runId"', '"attempt"', '"conversationId"', '"changeCheck"', '"alreadyRequested"']) {
    assert.notEqual(change("=> " + key, '=> "other"'), expected, key)
  }
  assert.notEqual(change('("unchanged", CompletionOutcomeV1::NoFindings)', '("same", CompletionOutcomeV1::NoFindings)'), expected)
  assert.notEqual(change('row["attempt"].as_u64().unwrap_or(1) + 1', 'row["attempt"].as_u64().unwrap_or(1) + 2'), expected)
})

test("automation envelopes keep the exact draft, optional project and explicit retry decision", async () => {
  const view = service({ ok: false, error: "automation_changed" }, 409)
  const decision = { id: "old", allow: false }
  const create = { ...draft, workspaceId: null, instructions: "a\n😀" }
  const result = await view.create(create)
  assert.deepEqual(result, { ok: false, error: "automation_changed" })
  await view.edit({ ...target, workspaceId: "  ", patch: { enabled: false, description: "x" } })
  await view.start({ ...target, workspaceId: " w ", changeDecision: decision })
  await view.retry({ ...current, useLatestDefinition: true })
  await view.remove({ ...target, workspaceId: null })
  assert.deepEqual(view.calls.map((call: { body?: unknown }) => call.body), [
    create,
    { workspaceRoot: scope.workspaceRoot, enabled: false, description: "x" },
    { ...scope, changeDecision: decision },
    { ...scope, runId: current.runId, useLatestDefinition: true },
    undefined,
  ])
  assert.equal(view.calls[4].url, "/api/codevalanche-desktop/automations/a?workspaceRoot=%2Fproject")
})
