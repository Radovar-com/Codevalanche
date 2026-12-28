import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"
import { historyPolicy } from "../../lib/agent/codevalancheProtocolReads.ts"
import { runState, statePolicy, runningAnswer, runningPolicy } from "../../lib/agent/codevalanchePassiveReads.ts"
import { invalidRunId } from "../../lib/agent/codevalancheRunRecoveryRead.ts"
import { fetchCodevalancheAgentStudioRunHistory } from "../../lib/agent/codevalancheAgentStudioClient.ts"
import { mergeRunHistoryRead } from "../../lib/agent/codevalancheAgentStudioHistoryMerge.ts"
import {
  normalizeCodevalancheAgentStudioWorkspaceRoot, resolveCodevalancheAgentStudioWorkspaceRootFromRef,
} from "../../lib/agent/codevalancheAgentStudioProjection.ts"
import { buildExternalDiffPreview, buildWorkspaceMutationAuditPreview } from "../../lib/agent/codevalancheAgentStudioProjectionExternalPreview.ts"
import { redactCodevalancheAgentStudioProjectionText } from "../../lib/agent/codevalancheAgentStudioProjectionRedaction.ts"
import { isRecord } from "../../lib/isRecord.ts"
import { studioRequest } from "../../lib/client-runtime/studioRequest.ts"
import {
  selectStudioConversationOwnedValue, updateStudioConversationOwnedValue,
} from "../../app/studio/_components/containers/studioConversationProjectionState.ts"

// Exercise the real screen functions without rendering, a session or live requests.
function screen(file, start, end, ports, expression, setup = "") {
  const source = readFileSync(new URL("../../app/studio/_components/" + file + ".ts", import.meta.url), "utf8")
  const first = source.indexOf(start)
  const last = end ? source.indexOf(end, first + 1) : source.length
  assert.ok(first >= 0 && last > first && first === source.lastIndexOf(start), file)
  const code = stripTypeScriptTypes(source.slice(first, last).replaceAll("export ", ""))
  return Function(...Object.keys(ports), '"use strict";\n' + setup + "\n" + code + "\nreturn " + expression)(...Object.values(ports))
}

const workspaceRoot = "E:/Project A"
const old = { runId: "old", workspaceId: "w", conversationId: "c", workspaceRoot, lastSeq: 7, lastTs: "" }

function historyScreen() {
  let records = { key: [old] }
  const historyScope = {}
  const historyScopeRef = { current: historyScope }
  const historyRequestRef = { current: null }
  const calls = [], warnings = []
  let respond
  const refresh = screen("containers/useCodevalancheDesktopAgentRunActions",
    "async function refreshDesktopAgentRunHistoryInScope(", "// Lot D", {
      historyScope, historyScopeRef, historyRequestRef, historyAuthorityKey: "key", workspaceRoot,
      historyPolicy, mergeRunHistoryRead, selectStudioConversationOwnedValue, updateStudioConversationOwnedValue,
      normalizeCodevalancheAgentStudioWorkspaceRoot, resolveCodevalancheAgentStudioWorkspaceRootFromRef,
      EMPTY_RUN_HISTORY: [], warnedHistoryScope: { current: null }, studioT: key => key, isCurrent: () => true,
      input: { workspace: { id: "w" }, conversationId: "c", setStudioFeedbackToast: value => warnings.push(value) },
      setHistories: update => { records = update(records) },
      fetchCodevalancheAgentStudioRunHistory: input => fetchCodevalancheAgentStudioRunHistory({
        ...input, fetchImpl: async (url, init) => { calls.push([url, init]); return respond() },
      }),
    }, "refreshDesktopAgentRunHistoryInScope")
  return {
    calls, warnings, leave: () => { historyScopeRef.current = {} },
    read: async send => {
      respond = send
      await refresh()
      assert.equal(historyRequestRef.current, null)
      return records.key.map(row => row.runId).sort()
    },
  }
}

test("runs.list refreshes only the requested workspace and preserves valid neighbors", async () => {
  const view = historyScreen()
  const valid = { runId: "valid", workspaceId: "w", workspaceRoot: "e:\\PROJECT A\\", conversationId: "c" }
  const legacy = { runId: "legacy" }
  const page = (...runs) => () => Response.json({ ok: true, runs })
  assert.deepEqual(await view.read(page(valid, { runId: 7 }, legacy)), ["legacy", "old", "valid"])
  const route = agentMessageRoutes["runs.list"]
  assert.deepEqual(view.calls, [[route.path + "?workspaceRoot=" + encodeURIComponent(workspaceRoot),
    { method: route.method, cache: "no-store" }]])
  assert.equal(view.warnings.length, 1)
  assert.deepEqual(await view.read(page(valid, legacy)), ["legacy", "valid"])
  assert.deepEqual(await historyScreen().read(page(legacy, valid, { ...valid, lastSeq: 8 })), ["legacy", "old"])
  // Two projects can share a folder: the other one's run is skipped and the list is still whole.
  const shared = historyScreen()
  assert.deepEqual(await shared.read(page(legacy, { ...valid, workspaceId: "other" })), ["legacy"])
  assert.equal(shared.warnings.length, 0)
  for (const fields of [{ workspaceRoot: "E:/Other" }, { workspaceRootRef: "local:E:/Other" }]) {
    const next = historyScreen()
    assert.deepEqual(await next.read(page(legacy, { ...valid, ...fields })), ["legacy", "old"])
    assert.equal(next.warnings.length, 1)
  }
})

test("runs.list cannot reclaim a foreign run or evict a neighbor on an omitted workspace id", async () => {
  const view = historyScreen()
  const page = run => () => Response.json({ ok: true, runs: [run, { runId: "legacy" }] })
  const unscoped = { runId: "run", workspaceRoot, workspaceRootRef: "local:" + workspaceRoot }
  assert.deepEqual(await view.read(page({ ...unscoped, workspaceId: "other" })), ["legacy"])
  assert.equal(view.warnings.length, 0)
  assert.deepEqual(await view.read(page(unscoped)), ["legacy"])
  assert.deepEqual(await view.read(page(unscoped)), ["legacy"])
  assert.equal(view.warnings.length, 1)
  assert.deepEqual(await view.read(page({ ...unscoped, workspaceId: "w" })), ["legacy", "run"])
  assert.deepEqual(await historyScreen().read(page(unscoped)), ["legacy", "run"])
})

test("runs.list ignores stale reads and cannot evict on refusal, timeout or corrupt JSON", async () => {
  const view = historyScreen()
  const empty = { ok: true, runs: [] }
  for (const send of [
    () => Response.json(empty, { status: 500 }), () => Response.json({ ...empty, error: "refused" }),
    () => new Response("{"), () => { throw Object.assign(Error(), { code: "native_request_timeout" }) },
    () => { view.leave(); return Response.json(empty) },
  ]) assert.deepEqual(await view.read(send), ["old"])
  assert.equal(view.calls.length, 5)
})

const target = { runId: "r", workspaceId: "w", conversationId: "c", artifactId: "a" }
const diff = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n"
const call = { toolCallId: "tool", capabilityId: "external_agent.run", providerId: "external-agent",
  status: "resolved", output: { diffArtifact: { artifactId: "a", format: "unified_diff", content: diff } } }
const state = { runId: "r", workspace: { id: "w", conversationId: "c" }, toolCalls: [null, call], evidence: [] }
const body = { ok: true, runId: "r", state }

const routeSource = readFileSync(new URL("../../lib/client-runtime/codevalancheRouteRequest.ts", import.meta.url), "utf8")
const makeRoute = Function("fetch", "setTimeout", stripTypeScriptTypes(routeSource.replaceAll("export ", "")) +
  "\nreturn requestCodevalancheRoute")

async function inspect(send) {
  const calls = []
  let expire, timeoutMs
  const requestCodevalancheRoute = makeRoute(async (url, options) => {
    calls.push([url, options.method, options.cache, timeoutMs, !!options.signal])
    return send(() => { expire(); options.signal.throwIfAborted() })
  }, (abort, ms) => { expire = abort; timeoutMs = ms; return {} })
  const read = screen("codevalancheStudioRunDiffInspection", "const NATIVE_WORKSPACE_OBSERVATION_FORMAT", null, {
    agentMessageRoutes, runState, statePolicy, invalidRunId, buildExternalDiffPreview, buildWorkspaceMutationAuditPreview,
    redactCodevalancheAgentStudioProjectionText, isRecord, requestCodevalancheRoute,
  }, "readCodevalancheStudioRunDiffInspection")
  const result = await read(target)
  const route = agentMessageRoutes["runs.read"]
  assert.deepEqual(calls, [[route.path(target.runId), route.method, "no-store", statePolicy.deadlines.inspection.value, true]])
  return result
}

test("runs.read shows only the requested run, owner and artifact, never a partial HTTP response", async () => {
  assert.deepEqual(await inspect(() => Response.json(body)), { status: "ready", diff, changedPaths: ["a.txt"] })
  for (const fields of [{ ok: false }, { error: "denied" }, { runId: "other" }, { state: { ...state, runId: "other" } },
    { state: { ...state, workspace: { ...state.workspace, id: "other" } } },
    { state: { ...state, workspace: { ...state.workspace, conversationId: "other" } } }]) {
    assert.deepEqual(await inspect(() => Response.json({ ...body, ...fields })), { status: "unavailable" })
  }
  assert.deepEqual(await inspect(() => new Response("{")), { status: "unavailable" })
  assert.deepEqual(await inspect(() => Response.json(body, { status: 403 })), { status: "unavailable" })
  assert.deepEqual(await inspect(expire => expire()), { status: "failed", reason: "timeout" })
  assert.deepEqual(await inspect(() => Response.json(body, { status: 206 })), { status: "unavailable" })
})

test("runs.read does not choose between different calls claiming the same artifact", async () => {
  const other = { ...call, toolCallId: "other", output: { diffArtifact: { ...call.output.diffArtifact, content: diff + "+conflict\n" } } }
  const collision = { ...body, state: { ...state, toolCalls: [call, other] } }
  assert.deepEqual(await inspect(() => Response.json(collision)), { status: "unavailable" })
})

const row = { runId: "active", origin: "conversation", status: "running", liveness: "live", summary: "Running",
  cancelRequested: false, lastTs: "", lastSeq: 1, activeChildCount: 0, childCount: 0, needsAttention: null }
const etag = '"first"'
function pollScreen() {
  let snapshot = { items: [row], sessionScope: "current", loaded: true, error: null }
  let respond, current = true
  const reports = [], answers = [], calls = []
  const probe = screen("useCodevalancheRunningWork", "async function readRunningWorkOnce(", "function clearPollTimer(", {
    agentMessageRoutes, runningAnswer, runningPolicy, notificationsHealthy: false,
    beginCodevalancheSessionBoundRequest: () => ({}), mayCodevalancheSessionBoundRequestPublish: () => current,
    notificationSessionScope: () => "current", readCurrentRunningWorkSnapshot: () => snapshot,
    getStateNotificationClient: () => ({ reportRead: (...args) => reports.push(args) }),
    notifyAnswer: items => answers.push(items), publish: value => { snapshot = value },
    studioRequest: (url, init) => studioRequest(url, { ...init, fetchImpl: async (path, request) => {
      calls.push([path, request.method, request.cache, new Headers(request.headers).get("if-none-match"), init.timeoutMs])
      return respond()
    } }),
  }, "({ readRunningWorkOnce, busy: () => inFlight })", "let inFlight = false, lastEtag = " + JSON.stringify(etag))
  return {
    reports, answers, calls, leave: () => { current = false },
    read: async send => {
      respond = send
      await probe.readRunningWorkOnce(false, "current")
      assert.equal(probe.busy(), false)
      return snapshot
    },
  }
}

test("runs.running polls the generated route, confirms matching validators and isolates late answers", async () => {
  const view = pollScreen()
  const unchanged = () => new Response(null, { status: runningPolicy.unchanged, headers: { etag } })
  assert.deepEqual((await view.read(unchanged)).items, [row])
  const route = agentMessageRoutes["runs.running"]
  assert.deepEqual(view.calls, [[route.path, route.method, "no-store", etag, runningPolicy.deadlines.clientAttempt.value]])
  assert.deepEqual(view.answers, [[row]])
  const pending = { ...row, runId: "next", status: "waiting_approval", needsAttention: "approval", attentionId: "item" }
  const listed = await view.read(() => Response.json({ ok: true, runs: [pending], serverNowMs: 42 }))
  assert.deepEqual(listed.items, [{ ...pending, status: "running" }])
  assert.equal(listed.clock.serverNowMs, 42)
  assert.deepEqual(await view.read(() => { view.leave(); return Response.json({ ok: true, runs: [] }) }), listed)
  assert.deepEqual(view.reports, [["running", true], ["running", true]])
})

test("runs.running cannot confirm an unchanged list with another validator", async () => {
  const view = pollScreen()
  const result = await view.read(() => new Response(null, { status: 304, headers: { etag: '"other"' } }))
  assert.ok(result.error)
  assert.deepEqual(result.items, [row])
  assert.deepEqual(view.reports, [["running", false]])
  assert.deepEqual(view.answers, [])
})

test("runs.running rejects partial HTTP success and failures without confirming absence", async () => {
  const empty = { ok: true, runs: [] }
  for (const send of [
    () => new Response("{"), () => { throw new DOMException("timeout", "TimeoutError") },
    () => Response.json(empty, { status: 500 }), () => Response.json({ ...empty, ok: false }),
    () => Response.json(empty, { status: 206 }),
  ]) {
    const view = pollScreen()
    const result = await view.read(send)
    assert.deepEqual(result.items, [row])
    assert.ok(result.error)
    assert.deepEqual(view.reports, [["running", false]])
    assert.deepEqual(view.answers, [])
    const next = { ...row, runId: "new" }
    const mixed = await view.read(() => Response.json({ ok: true, runs: [next, null, row, row] }))
    assert.deepEqual(mixed.items, [row, next])
    assert.ok(mixed.error)
    assert.equal(view.calls[1][3], null)
    assert.deepEqual(view.answers, [])
  }
})

test("runs.running keeps the last image across native failure and invalid counters then confirms a refreshed validator", async () => {
  const view = pollScreen()
  const next = { ...row, runId: "stale", liveness: "stale" }
  const native = {
    ok: true, serverNowMs: 1200, staleAfterMs: 60_000, runs: [row, next],
    counts: { live: 1, stale: 1 }, scanned: { runs: 3, replayed: 2 },
  }
  const listed = await view.read(() => Response.json(native, { headers: { etag } }))
  assert.deepEqual(listed.items, [row, next])
  assert.equal(listed.clock.serverNowMs, 1200)
  const failure = await view.read(() => Response.json({ ok: false, error: "busy", runs: [] }, { status: 500 }))
  assert.equal(failure.error, "busy")
  assert.equal(failure.items, listed.items)
  for (const extra of [
    { counts: { live: 0, stale: 0 } }, { counts: { live: 2, stale: 0 } },
    { scanned: { runs: 1, replayed: -1 } }, { staleAfterMs: "60000" },
  ]) {
    const bad = await view.read(() => Response.json({ ...native, ...extra }, { headers: { etag } }))
    assert.equal(bad.error, runningPolicy.errors[0])
    assert.equal(bad.items, listed.items)
    assert.equal(view.calls.at(-1)[3], null)
  }
  assert.equal(view.answers.length, 1)
  const legacy = await view.read(() => Response.json({ ok: true, runs: [next] }, { headers: { etag: '"fresh"' } }))
  assert.deepEqual(legacy.items, [next])
  assert.equal(view.calls.at(-1)[3], null)
  const unchanged = await view.read(() => new Response(null, { status: 304, headers: { etag: '"fresh"' } }))
  assert.equal(unchanged, legacy)
  assert.equal(view.calls.at(-1)[3], '"fresh"')
  assert.deepEqual(view.answers, [[row, next], [next], [next]])
})
