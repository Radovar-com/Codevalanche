import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { studioRequest, type StudioRequestInit } from "../../lib/client-runtime/studioRequest.ts"
import { codevalancheRoutePath } from "../../lib/generated/contracts/workspace-routes/index.ts"
import { AUTOMATION_OWNERSHIP_PROJECTS } from "../../lib/generated/contracts/wire-constants/wire-constants.ts"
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
  segment("async function automationRequest<", "const automationWrite ="),
  segment("const projectQuery =", "/** Both automation surfaces"),
  segment("export async function fetchCodevalancheStudioAutomationRuns(", "/** One row group"),
  segment("export async function fetchCodevalancheStudioAutomationRunOwnership(", "export async function createCodevalancheStudioAutomation("),
  segment("export async function fetchCodevalancheStudioAutomationSchedulerHealth(", "// Centralized trust copy"),
].join("\n")
function server(body: unknown, status = 200) {
  const requests: URL[] = []
  const ports = {
    ...readers, codevalancheRoutePath, automationInputs, AUTOMATION_OWNERSHIP_PROJECTS,
    studioRequest: (url: string, init: StudioRequestInit) => studioRequest(url, { ...init,
      fetchImpl: async (target, options) => {
        assert.equal(options?.method, "GET")
        requests.push(new URL(String(target), "https://service.invalid"))
        return body === undefined ? new Response("{") : Response.json(body, { status })
      } }),
  }
  const names = "{ list:fetchCodevalancheStudioAutomations, history:fetchCodevalancheStudioAutomationRuns, owners:fetchCodevalancheStudioAutomationRunOwnership, tick:fetchCodevalancheStudioAutomationSchedulerHealth }"
  const api = Function(...Object.keys(ports), stripTypeScriptTypes(client) + "\nreturn " + names)(...Object.values(ports))
  return { ...api, requests }
}
const at = "2026-01-02T00:00:00Z"
const scope = { workspaceRoot: "/project", workspaceId: "w" }
const automation = { ...scope, id: "a", slug: "first", name: "First", description: "", instructions: "Review", modelId: "",
  connectionId: null, harnessId: null, reasoningEffort: null, kind: "agent", executionLocality: "local", runMode: "local",
  trigger: { type: "schedule", preset: "daily", time: "8:15" }, enabled: true, revision: 1, createdAt: at, updatedAt: at,
  retryPolicy: { strategy: "none", maxAttempts: 1, baseDelayMs: 1000, maxDelayMs: 1000, retryCanceled: false },
  misfirePolicy: "skip", cooldown: { enabled: false, afterConsecutiveFailures: 2, cooldownMs: 60000 }, nativePermission: null }
const run = { runId: "r", automationId: "a", startedAt: at, outcome: "success", triggerFired: "schedule",
  findings: [], changedPaths: [" a "], mode: "local", summary: "Done" }
const item = { automation, running: false, runningRunId: null, scheduleLabel: "Daily", lastRun: run, nextRunAt: null,
  currentAttempt: 1, pendingRetry: null, cooldownUntil: null, cancelRequested: false, retryAttemptsExhausted: false }
const health = { schedulerAlive: true, lastTickAt: at, lastTickFired: 0, lastTickSkipped: 0, runningCount: 1, runningRunIds: ["r"] }
const page = { ok: true, workspaceRoot: scope.workspaceRoot, timeZone: "UTC", items: [item], health }
const entry = { automationId: "a", conversationId: "conversation", kind: "agent" }
const owner = { ...scope, ok: true, runs: [entry] }
const workspaces = [{ id: "w", rootDir: "/project" }, { id: "second", rootDir: "/project" }]
const note = { projectionId: "row", authorityId: "group", automationId: "a", scheduledForMs: 11,
  occurredAtMs: 13, skipReason: "previous_run_running", disposition: "deferred" }
const history = { ok: true, runs: [run], occurrences: [note] }
const query = { ...scope, automationId: "a", limit: 1 }

test("automation readers reject HTTP failures with success-shaped JSON on all four reads", async () => {
  const body = { ...page, ...history, workspaces: [owner] }
  const denied = server(body, 503)
  assert.deepEqual(await denied.list(scope), { ok: false, items: [] })
  assert.equal((await denied.history(query)).ok, false)
  assert.equal((await denied.owners({ workspaces })).get("w"), null)
  assert.deepEqual(await denied.tick(), { ok: false, health: null })
  assert.equal(denied.requests.length, 4)
  assert.equal((await server({ ok: false, error: "read_failed" }, 409).list(scope)).error, "read_failed")
  assert.equal((await server(undefined).list(scope)).error, "invalid_response_200")
})

test("automation list binds the workspace even when two projects share one folder", async () => {
  const service = server(page)
  assert.deepEqual(await service.list(scope), page)
  assert.equal(service.requests[0].searchParams.get("workspaceId"), "w")
  // A project moved to another folder, or a folder copied with its automations: still listed.
  const moved = { ...page, workspaceRoot: "/moved", items: [{ ...item, automation: { ...automation, workspaceId: "old" } }] }
  assert.deepEqual(await server(moved).list(scope), moved)
  assert.equal((await server({ ok: true, items: [], health: null }).list(scope)).ok, true)
  for (const fields of [{ items: null }, { items: [null] }, { items: [item, item] }, { code: "error" }]) {
    assert.equal((await server({ ...page, ...fields }).list(scope)).ok, false)
  }
  for (const fields of [{ running: true }, { lastRun: { ...run, automationId: "other" } }, { automation: { ...automation, trigger: null } },
    { automation: { ...automation, retryPolicy: { ...automation.retryPolicy, strategy: "other" } } }, { scheduleLabel: {} }]) {
    assert.equal((await server({ ...page, items: [{ ...item, ...fields }] }).list(scope)).ok, false)
  }
})

test("automation history separates a refused occurrence read from an empty history", async () => {
  const service = server(history)
  assert.deepEqual(await service.history(query), history)
  assert.equal(service.requests[0].searchParams.get("automationId"), "a")
  const partial = await server({ ...history, occurrences: [], occurrencesError: "automation_occurrences_unreadable" }).history(query)
  assert.equal(partial.ok, false)
  assert.deepEqual(partial.runs, [run])
  for (const fields of [{ runs: null }, { runs: [null] }, { runs: [{ ...run, automationId: "b" }] },
    { runs: [run, { ...run, runId: "x" }] }, { runs: [{ ...run, startedAt: "" }] }, { occurrences: [null] },
    { occurrences: [{ ...note, automationId: "other" }] }, { occurrences: [{ ...note, disposition: "skipped" }] }]) {
    assert.equal((await server({ ...history, ...fields }).history(query)).ok, false)
  }
})

test("an automation row that cannot be read hides only itself and marks the reply incomplete", async () => {
  const second = { ...item, automation: { ...automation, id: "b", slug: "second" }, lastRun: { ...run, automationId: "b" } }
  for (const bad of [null, { ...item, automation: { ...automation, runMode: "propose" } }, { ...item, automation: { ...automation, workspaceId: " " } }]) {
    const list = await server({ ...page, items: [item, bad, second] }).list(scope)
    assert.equal(list.ok, true)
    assert.deepEqual(list.items, [item, second])
    assert.equal(list.incomplete, true)
    assert.equal((await server({ ...page, items: [bad] }).list(scope)).ok, false)
  }
  assert.ok(!("incomplete" in await server(page).list(scope)))
  const runs = await server({ ...history, runs: [run, { ...run, runId: "x", startedAt: "" }] }).history({ ...query, limit: 2 })
  assert.equal(runs.ok, true)
  assert.deepEqual(runs.runs, [run])
  assert.deepEqual(runs.occurrences, [note])
  assert.equal(runs.incomplete, true)
  const notes = await server({ ...history, occurrences: [{ ...note, projectionId: "x", disposition: "skipped" }, note] }).history({ ...query, limit: 2 })
  assert.equal(notes.ok, true)
  assert.deepEqual(notes.runs, [run])
  assert.deepEqual(notes.occurrences, [note])
  assert.equal(notes.incomplete, true)
  assert.ok(!("incomplete" in await server(history).history(query)))
})

test("a recovered source with no summary keeps both its run and the last result in the list", async () => {
  assert.ok(read("desktop/domains/automations/src/runtime.rs").includes('run["summary"] = source.get("summary").cloned().unwrap_or(Value::Null)'))
  const recovered = { ...run, deliveryResolution: "source_succeeded", summary: null }
  const answer = await server({ ...history, runs: [recovered] }).history(query)
  assert.equal(answer.ok, true)
  assert.equal(answer.runs[0].runId, recovered.runId)
  assert.equal(answer.runs[0].summary, undefined)
  const list = await server({ ...page, items: [{ ...item, lastRun: recovered }] }).list(scope)
  assert.equal(list.ok, true)
  assert.equal(list.items[0].lastRun.runId, recovered.runId)
  assert.equal(list.items[0].lastRun.summary, undefined)
})

test("a damaged optional member of an old run leaves the run and the list on screen", async () => {
  const old = { ...run, startedAt: "yesterday", conversationId: null, error: null, finishedAt: "", skipReason: "retired",
    definition: { modelId: "m" }, attempt: 0, summary: {} }
  const clean = { ...run, startedAt: "yesterday", summary: undefined }
  const answer = await server({ ...history, runs: [old] }).history(query)
  assert.equal(answer.ok, true)
  assert.deepEqual(JSON.parse(JSON.stringify(answer.runs)), [JSON.parse(JSON.stringify(clean))])
  const list = await server({ ...page, items: [{ ...item, lastRun: old }] }).list(scope)
  assert.equal(list.ok, true)
  assert.equal(list.items[0].lastRun.runId, run.runId)
})

test("automation ownership never turns an unreadable project into a confirmed empty one", async () => {
  const second = { ...owner, workspaceId: "second", runs: [] }
  for (const fields of [{ runs: [null] }, { runs: [{ automationId: "" }] }, { workspaceRoot: "/other" }, { ok: false }]) {
    const answers = await server({ ok: true, workspaces: [{ ...owner, ...fields }, second] }).owners({ workspaces })
    assert.deepEqual([...answers], [["w", null], ["second", []]])
  }
  const duplicate = await server({ ok: true, workspaces: [owner, owner, second] }).owners({ workspaces })
  assert.deepEqual([...duplicate], [["w", null], ["second", []]])
  const good = await server({ ok: true, workspaces: [owner, second] }).owners({ workspaces })
  assert.deepEqual([...good], [["w", [entry]], ["second", []]])
})

test("ownership only accepts replies from the current batch, even when projects share a root", async () => {
  const request = Array.from({ length: AUTOMATION_OWNERSHIP_PROJECTS + 1 }, (_, index) =>
    ({ id: "p" + index, rootDir: scope.workspaceRoot }))
  const last = request[request.length - 1]!.id
  const calls: number[] = []
  const ports = {
    ...readers, codevalancheRoutePath, automationInputs, AUTOMATION_OWNERSHIP_PROJECTS,
    studioRequest: (url: string, init: StudioRequestInit) => studioRequest(url, { ...init,
      fetchImpl: async target => {
        const ids = new URL(String(target), "https://service.invalid").searchParams.getAll("workspaceId")
        calls.push(ids.length)
        return Response.json({ ok: true, workspaces: [{ ...owner, workspaceId: last, runs: ids.includes(last) ? [entry] : [] }] })
      } }),
  }
  const load = Function(...Object.keys(ports), stripTypeScriptTypes(client) +
    "\nreturn fetchCodevalancheStudioAutomationRunOwnership")(...Object.values(ports))
  const answers = await load({ workspaces: request })
  assert.deepEqual(answers.get(last), [entry])
  assert.deepEqual(calls, [1, AUTOMATION_OWNERSHIP_PROJECTS])
})

test("automation heartbeat checks claims and rejects duplicate or missing running IDs", async () => {
  assert.deepEqual(await server({ ok: true, health }).tick(), { ok: true, health })
  for (const patch of [{ runningCount: 0 }, { runningRunIds: [null] }, { runningCount: 2, runningRunIds: ["r", "r"] }, { schedulerAlive: "false" }]) {
    assert.deepEqual(await server({ ok: true, health: { ...health, ...patch } }).tick(), { ok: false, health: null })
  }
})

test("reads require the domain success status and preserve older snapshots", async () => {
  assert.equal((await server(page, 201).list(scope)).ok, false)
  assert.equal((await server(history, 202).history(query)).ok, false)
  assert.equal((await server({ ok: true, workspaces: [owner] }, 206).owners({ workspaces })).get("w"), null)
  assert.equal((await server({ ok: true, health }, 202).tick()).ok, false)
  assert.deepEqual(await server({ ok: true, health, backgroundScheduler: { started: false } }).tick(), { ok: true, health })
  assert.equal((await server({ ok: true, health, backgroundScheduler: 17 }).tick()).ok, false)
  assert.equal((await server({ ok: true, items: [], health: null }).list(scope)).ok, true)
  const partial = await server({ ...history, occurrences: "broken" }).history(query)
  assert.equal(partial.ok, false)
  assert.deepEqual(partial.runs, [run])
})

test("automation schema, limits and delivery vocabulary follow native owners", () => {
  const output = read(automationReadsOutput)
  assert.equal(renderAutomationReads(read), output)
  const mutate = (before: string, after: string) => renderAutomationReads((file: string) => read(file).replaceAll(before, after))
  for (const key of ['reply::Ownership { ok: Flag, workspaces }', 'items, health: Object(health)', 'runs: visible.into_iter()',
    'health: Object(self.scheduler_health()?)', 'health["runningCount"]', 'id: named.map(str::to_owned)',
    'n["disposition"]', '"scheduledForMs":e.scheduled_for_ms', 'self.beat.reconcile_archive(c, now)?',
    'self.beat_reply(&r.context, r.now_ms)', 'notes.is_err().then', 'automation: StoredText(r["automationId"].clone())']) {
    assert.throws(() => mutate(key, "missing"), /Automation read contract/u, key)
  }
  for (const key of ["items", "workspaces", "runs", "health", "occurrencesError", "backgroundScheduler", "alreadyTicking"]) {
    assert.notEqual(mutate('=> "' + key + '"', '=> "other"'), output, key)
  }
  for (const key of [".take(50)", ".clamp(1, 120)", "pub workspace_root: String", 'Scheduled=>"schedule"']) {
    assert.notEqual(mutate(key, key.replace("50", "44").replace("120", "118").replace("workspace_root", "folder").replace('"schedule"', '"scheduled"')), output)
  }
})

test("automation query keys follow the native projection without conflating repeated roots", async () => {
  const view = server({}, 400)
  const workspaceRoot = "/spa ce/+/ț🚀"
  const workspaceId = "  p&2  "
  await view.list({ workspaceRoot, workspaceId })
  await view.history({ workspaceRoot, workspaceId, automationId: "a#2", limit: -3 })
  await view.owners({ workspaces: [{ rootDir: workspaceRoot, id: "p1" }, { rootDir: workspaceRoot, id: "p2" }] })
  await view.tick()
  assert.deepEqual(view.requests.map((url: URL) => [url.pathname, Array.from(url.searchParams)]), [
    ["/api/codevalanche-desktop/automations", [["workspaceRoot", workspaceRoot], ["workspaceId", "p&2"]]],
    ["/api/codevalanche-desktop/automations/runs", [["workspaceRoot", workspaceRoot], ["workspaceId", "p&2"], ["automationId", "a#2"], ["limit", "-3"]]],
    ["/api/codevalanche-desktop/automations/runs", [
      ["view", "ownership"], ["workspaceRoot", workspaceRoot], ["workspaceId", "p1"],
      ["workspaceRoot", workspaceRoot], ["workspaceId", "p2"],
    ]],
    ["/api/codevalanche-desktop/automations/tick", []],
  ])
})

test("automation inputs reject lost native bindings and propagate supported key changes", () => {
  const mutate = (before: string, after: string) => renderAutomationReads((file: string) => read(file).replaceAll(before, after))
  const output = read(automationReadsOutput)
  for (const before of [
    "input::ROOT.all(&r.query)", "input::PROJECT.first(&r.query)", "input::RUN.text(&r.body)",
    "input::LATEST.enabled(&r.body)", "input::DECISION.get(&r.body)", "input::FILTER.first(&r.query)",
    "input::VIEW.first(&r.query)", "input::LIMIT.first(&r.query)", "Retry => Body",
  ]) assert.throws(() => mutate(before, "lost"), /Automation read contract/u, before)
  assert.throws(() => mutate("LATEST: Switch", "LATEST: Text"), /Automation read contract/u)
  for (const [before, after] of [
    ['FILTER: Text = "automationId"', 'FILTER: Text = "byAutomation"'],
    ['OWNERSHIP: &str = "ownership"', 'OWNERSHIP: &str = "owners"'],
    ['DECISION: Fragment = "changeDecision"', 'DECISION: Fragment = "choice"'],
  ]) assert.notEqual(mutate(before, after), output, before)
})

test("all five Studio automation transports retain resolvable route ownership", async () => {
  const { inspectBoundaryFixture } = await import("../../scripts/contracts/check-boundary.mjs")
  const data = "app/studio/_components/codevalancheStudioAutomationsData.ts"
  const fixture = inspectBoundaryFixture({
    [data]: source,
    [automationReadsOutput]: read(automationReadsOutput),
    "lib/generated/contracts/workspace-routes/index.ts": read("lib/generated/contracts/workspace-routes/index.ts"),
    "lib/client-runtime/studioRequest.ts": read("lib/client-runtime/studioRequest.ts"),
  })
  const transports = fixture.manual.filter((row: { file: string }) => row.file === data)
  assert.equal(transports.length, 5)
  for (const row of transports) {
    assert.equal(row.unresolved, false)
    assert.ok(row.ids.length > 0)
  }
  const expected = new Set(Object.values(automationInputs).map(input => "path:" + input.path))
  assert.deepEqual(new Set(transports.flatMap((row: { ids: string[] }) => row.ids)), expected)
})
