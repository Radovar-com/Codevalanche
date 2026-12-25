import assert from "node:assert/strict"
import type { TestContext } from "node:test"
import type { Browser } from "@playwright/test"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as copy } from "../../lib/localization/bundles/enStudio.ts"
import { prepareStaleWindow } from "./agentMessageWindowTransition.mts"

// Only the transport changes. The queue's wake subscription, the SSE reader,
// the prompt projection and the chat's own error banner run in Studio.
const recoveryEntry = `
  import { readCurrentRunningWorkSnapshot } from '@/app/studio/_components/useCodevalancheRunningWork'
  const transport = window.fetch
  window.__liveCursor = () => readCurrentRunningWorkSnapshot().cursor
  window.__queueFailures = 0
  window.__queueBack = false
  let liveSequence = 0
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href)
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    if (url.pathname === '/api/codevalanche-desktop/agent/live/stream' && method === 'GET') {
      return new Response(new ReadableStream({
        start(controller) {
          window.__sendIdleSnapshot = () => {
            const frame = { kind: 'snapshot', epoch: 'engine-b', seq: ++liveSequence, serverNowMs: Date.now(), rows: [] }
            controller.enqueue(new TextEncoder().encode('event: snapshot\\ndata: ' + JSON.stringify(frame) + '\\n\\n'))
          }
        }
      }), { headers: { 'content-type': 'text/event-stream' } })
    }
    if (url.pathname !== '/api/codevalanche/workspaces/workspace-fixture/prompt-queue' || !window.__refusedSend)
      return transport(input, init)
    if (!window.__queueBack) {
      if (method === 'GET' && url.searchParams.get('conversationId') === 'coordinator') window.__queueFailures++
      else window.__unexpectedQueueWrite = true
      return Response.json({ ok: false }, { status: 503 })
    }
    if (method === 'GET' && url.searchParams.get('conversationId') === 'coordinator') window.__queueReadBack = true
    const response = await transport(input, init)
    const reply = await response.json()
    // A row added while offline proves the mounted composer took a fresh read.
    reply.snapshot.sequence++
    reply.snapshot.rows = [queuedSteerRow('pqr_after_outage', 'after-outage', 'Check the second file')]
    return Response.json(reply, { status: response.status })
  }
`

export async function exerciseQueueRecovery(t: TestContext, browser: Browser, bundle: (wire: string, extra: string) => Promise<string>) {
  const { a, markerA, message, drafts, attempts, negotiations, replaceEngine } =
    await prepareStaleWindow(t, browser, wire => bundle(wire, recoveryEntry), true)
  const { page, editor, diagnose } = a
  const composer = page.getByTestId("composer-coordinator")
  const alert = page.getByTestId("creation-error-banner").getByRole("alert")
  const warning = copy["studio.runRefusal.queuePauseFailed"]
  const signal = alert.getByText(warning, { exact: true })
  const before = await page.evaluate(() => (window as any).__outcomes.length)
  const checkDraft = async () => {
    assert.ok(await editor.isVisible())
    assert.equal(await editor.inputValue(), message)
    assert.equal(drafts.get("coordinator")?.body, message)
    assert.deepEqual(attempts.map(call => [call.marker, call.body?.acceptedPrompt]), [[markerA, message]])
  }
  replaceEngine()
  await a.send()
  await page.waitForFunction(() => {
    const w = window as any
    return w.__refusedSend && w.__queueFailures > 0 && !w.__panels.coordinator.isPendingInitialStartNow()
  }).catch(cause => diagnose("queue unavailable after 409", cause))
  await signal.waitFor({ state: "visible" })
    .catch(cause => diagnose("visible queue warning", cause))
  await checkDraft()
  const outage = await page.evaluate(start => {
    const w = window as any
    const panel = w.__panels.coordinator
    return {
      running: panel.isRunningAgent, status: panel.desktopAgentProjection?.status,
      settled: w.__outcomes.slice(start).some(([id, state]: string[]) =>
        id === "coordinator" && (state === "completed" || state === "idle")),
      refused: w.__transportStages.filter((stage: unknown) => stage === 409).length,
    }
  }, before)
  t.diagnostic("Visible queue warning after refusal: " + JSON.stringify(outage))
  assert.equal(outage.refused, 1)
  assert.equal(outage.status, "failed")
  assert.equal(outage.settled, false, "an unconfirmed pause cannot settle the turn")

  await page.evaluate(() => {
    Reflect.set(window, "__queueBack", true)
    window.dispatchEvent(new Event("online"))
  })
  await page.waitForFunction(() => {
    const w = window as any
    return w.__queueReadBack && w.__sendIdleSnapshot &&
      w.__panels.coordinator.queuedPrompts.some((row: any) => row.id === "after-outage")
  }).catch(cause => diagnose("fresh queue on wake", cause))
  // Deliver a real stream frame only after the queue has refreshed. An empty
  // live set can retire the optimistic spinner but cannot acknowledge a pause.
  await page.evaluate(() => (window as any).__sendIdleSnapshot())
  await page.waitForFunction(() => {
    const w = window as any
    const panel = w.__panels.coordinator
    return w.__liveCursor()?.epoch === "engine-b" && !panel.isRunningAgent &&
      !panel.isSubmittingPrompt && !panel.isPendingInitialStartNow()
  }).catch(cause => diagnose("idle after native snapshot", cause))
  const send = composer.getByRole("button", { name: copy["studio.core.sendMessage"], exact: true })
  await send.waitFor({ state: "visible" }).catch(cause => diagnose("Send after reconnect", cause))
  assert.ok(await send.isEnabled())
  assert.equal(await composer.getByTestId("composer-stop-mark").isVisible(), false)
  const result = await page.evaluate(() => {
    const w = window as any
    return {
      running: w.__panels.coordinator.isRunningAgent,
      mounts: w.__mounts.coordinator,
      submits: w.__submitted,
      unexpectedWrite: !!w.__unexpectedQueueWrite,
      steers: w.__requests.filter((r: any) => r.method === "POST" && r.url.endsWith("/queued-steer")).length,
      writes: w.__requests.filter((r: any) => r.method === "POST" && r.url.endsWith("/prompt-queue"))
        .map((r: any) => [r.body.kind, r.body.conversationId, r.body.expectedGeneration, r.body.expectedSequence]),
      rows: w.__panels.coordinator.queuedPrompts.map((row: any) => [row.id, row.queueDelivery.state]),
    }
  })
  t.diagnostic("Queue after reconnect: " + JSON.stringify(result))
  assert.equal(result.running, false)
  assert.equal(result.mounts, 1)
  assert.equal(result.submits, 1)
  assert.equal(result.unexpectedWrite, false)
  assert.equal(result.steers, 0)
  assert.equal(negotiations.length, 1)
  if (result.writes.length === 0) {
    assert.deepEqual(result.rows, [["after-outage", "queued"]])
    assert.ok(await signal.isVisible(), "without a pause the warning must remain visible")
  } else {
    assert.deepEqual(result.writes, [["pause", "coordinator", "pqg_fixture", 1]])
    assert.deepEqual(result.rows, [["after-outage", "paused"]])
  }
  await checkDraft()
  assert.deepEqual(a.errors, [])
}
