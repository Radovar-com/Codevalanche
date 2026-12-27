import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../helpers/localizedTexts.mts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// Keep the hook, controller, card, Stop reader and wire client in the bundle.
// Only the transport and the host callbacks are synthetic.
let compiled: Promise<string> | undefined
const bundle = () => buildCodevalancheChromiumBundle({
  entry: `
    import React from "react"
    import {createRoot} from "react-dom/client"
    import {flushSync} from "react-dom"
    import {useAlternateModelContinuation} from "@/app/studio/_components/containers/useAlternateModelContinuation"
    import {announceAlternateModelQuotaPause, announceAlternateModelUsageFailure} from "@/app/studio/_components/containers/agentChatAlternateModelContinuation"
    import {CodevalancheStudioContinueAlternateModelOffer as Offer} from "@/app/studio/_components/CodevalancheStudioContinueAlternateModelOffer"

    const runId = "run_quota"
    const workspace = { id: "project", conversationId: "chat", rootRef: "local:fixture" }
    const modelId = "codex:gpt-5-codex"
    const failure = "codex_cli_usage_limit_reached"
    const details = { provider: "codex", modelId, authRoute: "codex_chatgpt_subscription" }
    const output = { codevalancheSubscriptionQuota: { format: "codevalanche-agent-subscription-quota/v1", details } }
    const state = { runId, workspace, status: "running", cancelRequested: false, pendingApprovalIds: [],
      toolCalls: [{ toolCallId: "tool", status: "resolved", output }], permissionSnapshot: [], effectivePermissions: [],
      planProposals: [], evidence: [], claimWaivers: [], externalDiffDecisions: [], degradedEvents: [] }
    const pause = { attempted: true, paused: true, error: null }
    const options = [{ id: "claude:claude-sonnet-5", label: "Alternative", providerStatus: "ready",
      modelChoice: { driverId: "anthropic-cli", connectionId: "fixture", modelId: "claude-sonnet-5", harnessId: "claude-code" },
      harnessAvailability: [{ harnessId: "claude-code", executable: true }] }]
    const calls = [], signals = [], effects = [], results = []
    const probe = window.probe = { calls, effects, results, current: true, permission: false }
    const reply = (body, status = 200) => Response.json({ requestId: "reply", runId, ...body }, { status })
    window.fetch = async (input, init = {}) => {
      const path = new URL(input, location.href).pathname
      if (path === "/api/codevalanche-desktop/settings") return Response.json({ ok: true, settings: {} })
      const scenario = probe.scenario
      const events = "/api/codevalanche-desktop/agent/runs/run_quota/events"
      const cancel = "/api/codevalanche-desktop/agent/runs/run_quota/cancel"
      if (path === events && init.method === "GET") {
        calls.push("GET")
        if (calls.length === 1) {
          const before = probe.failed ? { ...state, status: "failed", failedReason: failure } : state
          if (scenario === "incomplete") return reply({ ok: true, state: { ...before, toolCalls: null } })
          return reply({ ok: true, state: scenario === "foreign" ? { ...before, runId: "other" } : before },
            scenario === "bad-read" ? 503 : 200)
        }
        if (scenario === "stale") {
          probe.current = false
          // A new visit owns a different pause when the original read completes.
          flushSync(() => window.nextVisit())
        }
        if (scenario === "read-expired") throw new DOMException("Read expired", "TimeoutError")
        if (scenario === "foreign-event") return reply({ ok: true, state: { ...state, status: "cancelled" },
          events: [{ runId: "other", kind: "run.cancelled" }] })
        const status = scenario === "pending-read" ? "cancel_requested" : "cancelled"
        return reply({ ok: true, state: { ...state, status }, events: [] }, scenario === "lost-read" ? 503 : 200)
      }
      if (path !== cancel || init.method !== "POST") {
        calls.push("unexpected " + path)
        throw Error("Unexpected request")
      }
      calls.push("POST")
      signals.push(init.signal)
      const command = JSON.parse(init.body)
      const header = new Headers(init.headers).get("x-codevalanche-command-id")
      probe.validId = probe.validId !== false && typeof command.id === "string" && !!command.id && header === command.id
      probe.identical = probe.identical !== false && (!probe.body || probe.body === init.body)
      probe.body = init.body
      probe.fresh = signals.every(signal => signal instanceof AbortSignal) && new Set(signals).size === signals.length
      if (["expired", "pending-read", "lost-read", "read-expired", "foreign-event", "stale"].includes(scenario) ||
          (scenario === "retry" && signals.length === 1)) throw new DOMException("Expired", "TimeoutError")
      if (scenario === "queue-failed") return reply({ ok: true, state: { runId, status: "cancelled" },
        queuePause: { attempted: true, paused: false, error: "pause_failed" } })
      if (scenario === "pending") return reply({ ok: true, state: { runId, status: "cancel_requested" }, queuePause: pause })
      if (scenario === "not-attempted") return reply({ ok: true, state: { runId, status: "failed" },
        queuePause: { attempted: false, paused: false, error: null } })
      const terminal = "run_terminal:" + runId + ":run.failed"
      if (scenario === "failed-state") return reply({ ok: true, state: { runId, status: "failed" }, queuePause: pause })
      if (scenario === "bad-pause") return reply({ ok: true, state: { runId, status: "failed" },
        queuePause: { attempted: false, paused: true, error: null } })
      if (scenario === "conflict") return reply({ ok: false, error: terminal, state: { runId, status: "finished" }, queuePause: pause })
      if (scenario === "refused") return reply({ ok: false, error: "host_stop_failed", queuePause: pause })
      if (scenario === "terminal" || scenario === "http" || scenario === "wrong-terminal") {
        return reply({ ok: false, error: scenario === "wrong-terminal" ? "run_terminal:run_quota:other:run.failed" : terminal,
          queuePause: pause }, scenario === "http" ? 503 : 200)
      }
      return reply({ ok: true, state: { runId, status: probe.failed ? "failed" : "cancelled" },
        ...(scenario === "kept" ? { answerKept: true } : {}),
        ...(scenario === "missing" ? {} : { queuePause: pause }) })
    }
    function Screen() {
      const [selected, select] = React.useState(modelId)
      const [successor, setSuccessor] = React.useState(false)
      window.nextVisit = () => setSuccessor(true)
      const handle = useAlternateModelContinuation({
        workspaceId: workspace.id, conversationId: workspace.conversationId, authorityIdentity: successor ? "next" : "visit",
        isCurrent: () => successor || probe.current, selectedModelId: selected, options, limitFlags: {},
        currentRun: successor ? { runId: "next_run", quotaPause: {
          runId: "next_run", workspaceId: workspace.id, conversationId: workspace.conversationId,
          toolCallId: "next_tool", provider: "codex", failedModelId: modelId,
          connectionId: null, observedAt: null, resetAt: null,
        }} : undefined,
        selectModel: id => { effects.push("select"); select(id); return true },
        nativePermissionAdmission: { read: () => { probe.permission = true; return "admitted" } },
        nativePermission: { contractId: "claude-code", value: "plan", native: { permissionMode: "plan" } },
        submit: async () => { effects.push("submit"); return true }
      })
      const record = fn => async (...args) => {
        try {
          const result = await fn(...args)
          results.push(result)
          return result
        } catch (error) {
          results.push("rejected")
          throw error
        }
      }
      probe.visiblePause = handle.quotaPause?.runId
      return <Offer {...handle} options={options} onContinue={record(handle.onContinue)}
        onCancelResume={record(handle.onCancelResume)} />
    }
    window.start = (scenario, failed) => {
      Object.assign(probe, { scenario, failed })
      const source = { runId, runContext: { workspaceId: workspace.id, conversationId: workspace.conversationId },
        draft: { id: "draft", modelId, body: "Synthetic request" } }
      if (failed) announceAlternateModelUsageFailure({ ...source, status: "failed", failedReason: failure })
      else announceAlternateModelQuotaPause({ ...source, checkpoint: { status: "paused_quota" } })
    }
    function Fixture() {
      React.useEffect(() => { window.__ready = true }, [])
      return <Screen/>
    }
    createRoot(document.getElementById("root")).render(<Fixture/>)
  `,
})

async function press(t: TestContext, scenario: string, failed: boolean, continuing = failed) {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await (compiled ??= bundle()), {
    origin: "https://codevalanche-component.test", language: "en",
  })
  await page.evaluate(args => (window as any).start(args.scenario, args.failed), { scenario, failed })
  const card = page.getByTestId("studio-continue-alternate-model")
  const button = continuing ? card.getByRole("button").last() : card.getByTestId("cancel-auto-resume")
  await button.click()
  await page.waitForFunction(() => (window as any).probe.results.length === 1)
  const observed = await page.evaluate(() => (window as any).probe)
  assert.deepEqual(errors, [])
  if (observed.calls.includes("POST")) {
    const body = JSON.parse(observed.body)
    assert.equal(body.reason, continuing ? "continue_with_another_model" : "user")
    assert.equal(body.autoCancelIfSafe, true)
    assert.equal(observed.validId, true)
    assert.equal(observed.fresh, true)
  }
  assert.equal(observed.permission, observed.effects.includes("select"))
  return { observed, card, button, page, errors }
}

const invalidReads = ["bad-read", "foreign", "incomplete"]
for (const scenario of [...invalidReads, "refused", "http", "wrong-terminal", "kept", "pending", "missing",
  "conflict", "bad-pause", "not-attempted"]) {
  test("continuation cannot accept a paused queue alone: " + scenario, async t => {
    const { observed, card } = await press(t, scenario, true)
    assert.deepEqual(observed.calls, invalidReads.includes(scenario) ? ["GET"] : ["GET", "POST"])
    assert.deepEqual(observed.results, [false])
    assert.deepEqual(observed.effects, [])
    await card.getByRole("alert").waitFor()
  })
}

for (const scenario of ["terminal", "failed-state", "paused"]) {
  test("a verified source and confirmed queue pause allow a single continuation: " + scenario, async t => {
    const { observed, card } = await press(t, scenario, scenario !== "paused", true)
    assert.deepEqual(observed.calls, ["GET", "POST"])
    assert.deepEqual(observed.effects, ["select", "submit"])
    assert.deepEqual(observed.results, [true])
    await card.waitFor({ state: "detached" })
  })
}

for (const scenario of ["expired", "pending-read", "lost-read", "read-expired", "foreign-event", "stale", "retry"]) {
  test("cancel auto-resume checks the result of the original Stop: " + scenario, async t => {
    const { observed, button, card, page, errors } = await press(t, scenario, false)
    const retried = scenario === "retry"
    assert.deepEqual(observed.calls, retried ? ["GET", "POST", "POST"] : ["GET", "POST", "POST", "GET"])
    assert.equal(observed.identical, true)
    assert.deepEqual(observed.effects, [])
    assert.deepEqual(observed.results, [retried])
    if (retried) return card.waitFor({ state: "detached" })
    await button.waitFor()
    if (scenario === "stale") {
      assert.equal(observed.current, false)
      assert.equal(observed.visiblePause, "next_run")
      assert.equal(await button.isEnabled(), true)
      assert.equal(await card.getByRole("alert").count(), 0)
      assert.deepEqual(errors, [])
      return
    }
    const key = scenario === "expired" ? "studio.core.queueRetryUnconfirmed" : "studio.core.agentBackgroundWorkStoppedUnconfirmed"
    await card.getByText(String(CODEVALANCHE_STUDIO_MESSAGES_EN[key]), { exact: true }).waitFor()
    if (scenario === "expired") {
      await page.evaluate(() => { (window as any).probe.scenario = "confirmed" })
      await button.click()
      await card.waitFor({ state: "detached" })
      const after = await page.evaluate(() => (window as any).probe)
      assert.deepEqual(after.calls, ["GET", "POST", "POST", "GET", "GET", "POST"])
      assert.deepEqual(after.results, [false, true])
      assert.equal(after.identical, true)
      assert.equal(after.validId, true)
      assert.equal(after.fresh, true)
      assert.deepEqual(errors, [])
    }
  })
}

test("continuation cannot select or send after expiry even if the run has stopped", async t => {
  const { observed, card } = await press(t, "expired", false, true)
  assert.deepEqual(observed.calls, ["GET", "POST", "POST", "GET"])
  assert.deepEqual(observed.results, [false])
  assert.deepEqual(observed.effects, [])
  await card.getByRole("alert").waitFor()
})

test("a previous stop does not turn a later refusal into confirmation of the queue pause", async t => {
  const { observed, button, card, page, errors } = await press(t, "queue-failed", false, true)
  assert.deepEqual(observed.calls, ["GET", "POST"])
  assert.deepEqual(observed.results, [false])
  assert.deepEqual(observed.effects, [])
  await card.getByText(String(CODEVALANCHE_STUDIO_MESSAGES_EN["studio.runRefusal.queuePauseFailed"]), { exact: true }).waitFor()
  await page.evaluate(() => { (window as any).probe.scenario = "refused" })
  await button.click()
  await page.waitForFunction(() => (window as any).probe.results.length === 2)
  const after = await page.evaluate(() => (window as any).probe)
  assert.deepEqual(after.calls, ["GET", "POST", "GET", "POST"])
  assert.deepEqual(after.results, [false, false])
  assert.deepEqual(after.effects, [])
  assert.equal(after.permission, false)
  assert.equal(after.identical, false)
  await card.getByRole("alert").waitFor()
  assert.deepEqual(errors, [])
})

for (const continuing of [false, true]) {
  test("a kept answer blocks completion even with cancellation and queue receipts, continuing=" + continuing, async t => {
    const { observed, card } = await press(t, "kept", false, continuing)
    assert.deepEqual(observed.calls, ["GET", "POST"])
    assert.deepEqual(observed.results, [false])
    assert.deepEqual(observed.effects, [])
    assert.equal(observed.permission, false)
    await card.getByRole("alert").waitFor()
    await card.getByTestId("cancel-auto-resume").waitFor()
  })
}

for (const repeat of [true, false]) {
  test("only the same intent can replay an unconfirmed continuation, repeat=" + repeat, async t => {
    const { observed, card, button, page, errors } = await press(t, "expired", false, true)
    assert.deepEqual(observed.calls, ["GET", "POST", "POST", "GET"])
    assert.deepEqual(observed.results, [false])
    assert.deepEqual(observed.effects, [])
    assert.equal(observed.identical, true)
    await card.getByText(String(CODEVALANCHE_STUDIO_MESSAGES_EN["studio.core.queueRetryUnconfirmed"]), { exact: true }).waitFor()
    await page.evaluate(() => { (window as any).probe.scenario = "confirmed" })
    await (repeat ? button : card.getByTestId("cancel-auto-resume")).click()
    await page.waitForFunction(() => (window as any).probe.results.length === 2)
    const after = await page.evaluate(() => (window as any).probe)
    assert.deepEqual(after.calls, ["GET", "POST", "POST", "GET", "GET", "POST"])
    assert.deepEqual(after.results, [false, true])
    assert.deepEqual(after.effects, repeat ? ["select", "submit"] : [])
    assert.equal(after.permission, repeat)
    assert.equal(after.validId, true)
    assert.equal(after.fresh, true)
    assert.equal(after.identical, repeat)
    assert.equal(JSON.parse(after.body).id === JSON.parse(observed.body).id, repeat)
    assert.equal(JSON.parse(after.body).reason, repeat ? "continue_with_another_model" : "user")
    await card.waitFor({ state: "detached" })
    assert.deepEqual(errors, [])
  })
}
