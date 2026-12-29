import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import test from "node:test"
import {
  loadCodevalancheStudioAiReviewLedger,
  persistCodevalancheStudioAiReviewDecision,
} from "../../app/studio/_components/containers/agentChatAiReviewDecisions.ts"
import { readCodevalancheStudioServerReason } from "../../app/studio/_components/codevalancheStudioFailureMessage.ts"

const workspaceId = "ws /?#% é"
const route = "/api/codevalanche/workspaces/ws%20%2F%3F%23%25%20%C3%A9/ai-review-decisions"
const runId = "run-review"
const path = "src/file.ts"
const hunkId = "hunk_" + "1".repeat(32)
const diffSha256 = "a".repeat(64)
const comment = { id: "thread", comment: "Review comment", createdAt: "2026-12-01T00:00:00Z", revision: 1 }

test("the Review ledger consumer contains no literal route", () => {
  const client = new URL("../../app/studio/_components/containers/agentChatAiReviewDecisions.ts", import.meta.url)
  const literalPath = readFileSync(client, "utf8").match(/\/api\/[^"'\x60]*\/ai-review-decisions/u)?.[0]
  assert.equal(literalPath, undefined)
})

test("all five ledger operations send the generated descriptors through the canonical request", async t => {
  const client = new URL("../../app/studio/_components/containers/agentChatAiReviewDecisions.ts?contract-probe", import.meta.url)
  const generated = new URL("../../lib/generated/contracts/workspace-routes/index.ts", import.meta.url).href
  const probe = "data:text/javascript," + encodeURIComponent(
    "import { codevalancheAiReviewDecisionsRequests as actual } from " + JSON.stringify(generated) + ";\n" +
    "export * from " + JSON.stringify(generated) + ";\n" +
    "export const codevalancheAiReviewDecisionsRequests = {\n" +
    "  GET(workspace) { return { path: actual.GET(workspace).path + '?contract=read%2Fprobe', method: 'HEAD' } },\n" +
    "  POST(workspace) { return { path: actual.POST(workspace).path + '?contract=write%2Fprobe', method: 'PATCH' } },\n" +
    "};",
  )
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context)
      return context.parentURL === client.href && resolved.url === generated ? { url: probe, shortCircuit: true } : resolved
    },
  })
  t.after(() => hook.deregister())
  const review = await import(client.href) as typeof import("../../app/studio/_components/containers/agentChatAiReviewDecisions.ts")
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const record = { workspaceId, runId, path, createdAt: comment.createdAt, deleted: false, revision: 1 }
  const thread = { ...record, kind: "comment", scope: "hunk", hunkId, diffSha256, commentId: comment.id, comment: comment.comment }
  const answers = [
    { ok: true, decisions: [{ runId, path, decision: "accepted" }] },
    { ok: true, decision: { ...record, id: "event", kind: "decision", decision: "rejected", scope: "file" } },
    { ok: true, decision: { ...thread, id: comment.id } },
    { ok: true, decision: { ...thread, id: "event-two", revision: 2 } },
    { ok: true, decision: { ...thread, id: "event-three", revision: 3, deleted: true, comment: null } },
  ]
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    return Response.json(answers[calls.length - 1], { status: [200, 201, 201, 200, 200][calls.length - 1] })
  })

  assert.deepEqual(await review.loadCodevalancheStudioAiReviewLedger({ workspaceId }), {
    decisions: { [review.buildAiReviewDecisionKey(runId, path)]: "accepted" }, comments: {},
  })
  assert.equal(await review.persistCodevalancheStudioAiReviewDecision({ workspaceId, runId, path, decision: "rejected" }), undefined)
  assert.deepEqual(await review.persistCodevalancheStudioAiReviewComment({ workspaceId, runId, path, hunkId, diffSha256, comment: comment.comment }), comment)
  assert.deepEqual(await review.persistCodevalancheStudioAiReviewCommentEdit({ workspaceId, commentId: comment.id, expectedRevision: 1, comment: comment.comment }), { ...comment, revision: 2 })
  assert.equal(await review.persistCodevalancheStudioAiReviewCommentDelete({ workspaceId, commentId: comment.id, expectedRevision: 2 }), undefined)

  assert.deepEqual(calls.map(({ url, init }) => [url, init?.method]), [
    [route + "?contract=read%2Fprobe", "HEAD"],
    ...Array(4).fill([route + "?contract=write%2Fprobe", "PATCH"]),
  ])
  for (const { init } of calls) assert.ok(init?.signal instanceof AbortSignal)
  assert.equal(calls[0]?.init?.cache, "no-store")
  for (const { init } of calls.slice(1)) {
    assert.equal(new Headers(init?.headers).get("Content-Type"), "application/json")
  }
  assert.deepEqual(calls.slice(1).map(({ init }) => JSON.parse(init?.body as string)), [
    { runId, path, decision: "rejected", scope: "file" },
    { kind: "comment", runId, path, scope: "hunk", hunkId, diffSha256, comment: comment.comment },
    { kind: "comment", op: "edit", commentId: comment.id, expectedRevision: 1, comment: comment.comment },
    { kind: "comment", op: "delete", commentId: comment.id, expectedRevision: 2 },
  ])
})

test("an injected transport still receives the exact request and refusal reason", async () => {
  const reason = "The review ledger is unavailable."
  const fetchImpl = async (url: string | URL, init?: RequestInit) => {
    assert.equal(url, route)
    const { method, ...options } = init ?? {}
    assert.equal(method ?? "GET", "GET")
    assert.deepEqual(options, { cache: "no-store" })
    return Response.json({ ok: false, error: reason }, { status: 403 })
  }
  await assert.rejects(loadCodevalancheStudioAiReviewLedger({ workspaceId, fetchImpl }),
    error => readCodevalancheStudioServerReason(error) === reason)
})

for (const { label, timeoutMs, request } of [
  { label: "read", timeoutMs: 60_000, request: () => loadCodevalancheStudioAiReviewLedger({ workspaceId }) },
  { label: "write", timeoutMs: 300_000, request: () => persistCodevalancheStudioAiReviewDecision({ workspaceId, runId, path, decision: "accepted" }) },
]) {
  test("an unanswered default ledger " + label + " carries the canonical timeout signal", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    let signal: AbortSignal | undefined
    t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
      const current = init?.signal
      assert.ok(current, "ledger request carries the canonical signal")
      signal = current
      return await new Promise<Response>((_resolve, reject) => {
        current.addEventListener("abort", () => reject(current.reason), { once: true })
      })
    })
    const pending = request()
    t.mock.timers.tick(timeoutMs - 1)
    const premature = signal?.aborted
    t.mock.timers.tick(1)
    await assert.rejects(pending, { name: "TimeoutError", code: "native_request_timeout", timeoutMs })
    assert.equal(premature, false)
  })
}
