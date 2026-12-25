import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { regressions } from "../../scripts/contracts/agent-action-regression-cases.mjs"
import { changeOnce, evaluateRegression } from "../../scripts/contracts/agent-action-regressions.mjs"

const expected = new Map([
  ["approval-preview-boundary", "split-surrogate:once,deny"],
  ["approval-session-folder", "folder-reduced-to-parentheses"],
  ["approval-network-scope", "network-relabelled-terminal"],
  ["approval-network-card", "network-card-unsupported"],
  ["question-last-choice", "options-rejected-at-20"],
  ["question-long-list", "options-rejected-at-13"],
])

test("consumer mutations are distinct and a single invocation reports their exact effects without editing sources", () => {
  const sources = () => regressions.map(row => readFileSync(new URL("../../" + row.file, import.meta.url), "utf8"))
  const before = sources()
  const changed = regressions.map((row, i) => {
    const source = changeOnce(before[i], row.before, row.after)
    assert.ok(source, row.id)
    assert.notEqual(source, before[i])
    return row.file + "\n" + source
  })
  assert.equal(new Set(changed).size, expected.size)
  const entry = fileURLToPath(new URL("../../scripts/contracts/agent-action-regressions.mjs", import.meta.url))
  const result = spawnSync(process.execPath, [entry], { encoding: "utf8", windowsHide: true })
  assert.deepEqual(sources(), before)
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(result.stdout.trim().split("\n").length, 1)
  const report = JSON.parse(result.stdout)
  const { cases, ...totals } = report
  assert.deepEqual(totals, { ok: true, total: 6, detected: 6, missed: 0, invalid: 0 })
  assert.deepEqual(cases, Array.from(expected, ([id, reason]) => ({ id, expected: reason, actual: reason, detected: true })))
})

test("a healthy preview survives the real approval client and its generated wire checks", async () => {
  const { sendCodevalancheAgentApprovalAnswer: send } = await import(
    "../../app/studio/_components/containers/agentChatHumanAnswerSend.ts"
  )
  const card = { approvalId: "approval_1", scope: "terminal.exec" as const, cwd: null, timeoutMs: null,
    commandPreview: "echo 😀 " + "x".repeat(120), expectedRequestEventRef: "native-request:run_1:4", expectedRequestRevision: 4 }
  const projection = { runId: "run_1", pendingApproval: card, pendingRemoteApproval: null, pendingUserQuestion: null }
  for (const choice of ["once", "deny"] as const) {
    const calls: RequestInit[] = []
    const result = await send({
      projection, approvalId: card.approvalId, scope: card.scope, choice,
      fetchImpl: async (_url, init) => {
        assert.ok(init)
        calls.push(init)
        return Response.json({ ok: true, requestId: "request_1", runId: "run_1",
          state: { runId: "run_1", status: "running" } })
      },
    })
    assert.equal(result?.ok, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].method, "POST")
    const body = calls[0].body
    assert.ok(typeof body === "string")
    const sent = JSON.parse(body)
    assert.equal(sent.scope, card.scope)
    assert.equal(sent.approvalId, card.approvalId)
    assert.equal(sent.grant, choice === "once" ? "auto" : "deny")
    assert.equal(sent.expectedRequestEventRef, card.expectedRequestEventRef)
    assert.equal(sent.expectedRequestRevision, card.expectedRequestRevision)
    assert.match(sent.resumePrompt, /echo 😀 x+…/u)
    assert.equal(sent.resumePrompt.isWellFormed(), true)
  }
})

test("missing, empty, unchanged, repeated and overlapping targets are invalid", () => {
  assert.equal(changeOnce("abc", "d", "x"), null)
  assert.equal(changeOnce("abc", "", "x"), null)
  assert.equal(changeOnce("abc", "b", "b"), null)
  assert.equal(changeOnce("aba", "a", "x"), null)
  assert.equal(changeOnce("aaa", "aa", "x"), null)
  assert.equal(changeOnce("abc", "b", "$&"), "a$&c")
  assert.equal(changeOnce("abc", "b", ""), "ac")
})

const sample = { ...regressions[0], before: "a", after: "b" }
const simulate = (...observations: unknown[]) => evaluateRegression(sample, "a", async () => observations.shift())

test("only the prescribed failure between two healthy controls earns a detection", async () => {
  const visits: string[] = []
  const row = await evaluateRegression(sample, "a", async (_case, source) => {
    visits.push(source)
    return source === "b" ? sample.expected : null
  })
  assert.deepEqual(visits, ["a", "b", "a"])
  assert.equal(row.detected, true)
  assert.equal(row.invalid, false)
  for (const result of [await simulate(null, null, null), await simulate(null, "unrelated", null)]) {
    assert.equal(result.detected, false)
    assert.equal(result.invalid, false)
  }
  for (const result of [
    await simulate(sample.expected),
    await simulate(null, sample.expected, sample.expected),
    await simulate(null, undefined, null),
    await evaluateRegression(sample, "aa", async () => null),
    await evaluateRegression(sample, "a", async (_case, source) => {
      if (source === "b") throw new Error(sample.expected)
      return null
    }),
  ]) {
    assert.equal(result.detected, false)
    assert.equal(result.invalid, true)
  }
})

for (const row of regressions) {
  test("a previously broken consumer fails the control before matching the edit: " + row.id, async () => {
    const source = readFileSync(new URL("../../" + row.file, import.meta.url), "utf8")
    const broken = changeOnce(source, row.before, row.after)
    assert.ok(broken)
    const result = await evaluateRegression(row, broken)
    assert.equal(result.actual, "control:" + expected.get(row.id))
    assert.equal(result.detected, false)
    assert.equal(result.invalid, true)
    assert.equal((await evaluateRegression(row, source)).detected, true)
  })
}
