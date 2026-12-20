/**
 * Owner, Windows 1.1.80 (Coordinator project, two agent tasks running): the
 * question "ce agent esti claude sau tip gpt ?" was sent to the running agent,
 * reached it (it is in the Claude run log), and its bubble stood in the
 * conversation with the composer empty. After switching panes and coming
 * back, the SAME words were in the composer again, Send active, with the
 * "could not confirm" notice. Nobody typed them.
 *
 * The sequence, on the real container wiring (the steer hook block and
 * `steerRunningAgent` are read out of AgentChatContainer.tsx), the real submit
 * entry, the real steer runtime, IndexedDB outbox and composer draft store:
 *   1. Send while the agent works: the words leave the box (B2) and go to the
 *      run; the run has them, but this tab cannot verify the answer.
 *   2. The conversation mounts again (pane switch and back).
 *   3. Recovery reconciles the open intent; the lookup still cannot verify it.
 * Before the fix, step 3 put the words back into the box: the record had been
 * taken from the EMPTIED box, whose content epoch still matched.
 *
 * Wanted: the box stays empty, the message keeps its own row marked "not
 * confirmed" with Send again, Send again is a lookup under the SAME identity
 * (never a second delivery), and the same words typed and sent on purpose
 * afterwards are a second, separate message.
 */
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { mountSol02SteerRenderer } from "../_helpers/sol02SteerRendererHarness.mts"

test("changing the next model does not invalidate a receipt from the live Claude run", async t => {
  const h = await mountSol02SteerRenderer(t, "accepted", { presentation: true, switchableModel: true })
  await h.page.locator("button[type=submit]").click()
  await h.waitForPost()
  const first = h.posts[0].messageId
  await h.page.evaluate(() => (window as any).__selectNextModel())
  await h.page.waitForFunction(() => (window as any).__read().chat.selectedChatModelId === "model_A")
  h.release()
  await h.page.waitForFunction(() => (window as any).__read().ui.results.length === 1)
  const after = await h.page.evaluate(() => (window as any).__read())
  assert.equal(after.chat.agentPrompt, "")
  assert.equal(after.chat.localEntries.filter((entry: any) => entry.id === `desktop-run-steer:run_A:${first}`).length, 1)
  const second = await h.page.evaluate(() => (window as any).__steerLive("Still address the working Claude"))
  assert.equal(second, "delivered")
  assert.equal(h.posts.length, 2, "each message is delivered once to the working run")
  assert.equal(new Set(h.posts.map(post => post.messageId)).size, 2)
  assert.deepEqual(h.errors, [])
})

test("a lost reply after changing model recovers the original message before announcing uncertainty", async t => {
  const h = await mountSol02SteerRenderer(t, "lost", { presentation: true, switchableModel: true, noPendingPrompt: true })
  await h.page.locator("button[type=submit]").click()
  await h.waitForPost()
  const id = h.posts[0].messageId
  await h.page.getByRole("textbox").fill("a newer draft")
  await h.page.evaluate(() => (window as any).__selectNextModel())
  await h.page.waitForFunction(() => (window as any).__read().chat.selectedChatModelId === "model_A")
  h.release()
  await h.page.waitForFunction(() => (window as any).__read().ui.results.length === 1)
  const after = await h.page.evaluate(() => (window as any).__read())
  assert.deepEqual(after.ui.errors, [], "a confirmed message must not leave an unconfirmed announcement")
  assert.equal(after.chat.agentPrompt, "a newer draft")
  assert.equal(after.chat.localEntries.filter((entry: any) => entry.id === `desktop-run-steer:run_A:${id}`).length, 1)
  assert.equal(h.posts.length, 1)
  assert.deepEqual(h.lookups.map(x => [x.action, x.messageId]), [["reconcile", id]])
  assert.deepEqual(h.errors, [])
})

test("a sent steer the tab could not verify never comes back into the composer after a pane switch", async t => {
  const h = await mountSol02SteerRenderer(t, "unknown", { presentation: true })
  h.lookupUnknown(true)
  const box = h.page.getByRole("textbox")

  // 1. Sent while the agent works; delivered on the server, answer unverifiable here.
  await h.page.locator("button[type=submit]").click()
  await h.waitForPost()
  const intentId = h.posts[0].messageId
  assert.equal(await box.inputValue(), "", "the sent words left the composer")
  h.release()
  await h.page.waitForFunction(() => (window as any).__read().ui.results.length === 1)
  assert.equal(await box.inputValue(), "", "an unverified answer leaves the words on their row, not in the box")

  // 2. Pane switch and back: the conversation's chat mounts again, same window.
  const lookupsBefore = h.lookups.length
  await h.page.evaluate(() => (window as any).__remount())
  await h.page.waitForFunction(() => (window as any).__ready && !(window as any).__read().recovering, null, { timeout: 10_000 })
  const deadline = Date.now() + 10_000
  while (h.lookups.length === lookupsBefore && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(h.lookups.length > lookupsBefore, "the return reconciled the open intent")
  await h.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))

  // 3. The box stays empty; the message keeps its own row, not confirmed, with Send again.
  const after = await h.page.evaluate(() => (window as any).__read())
  assert.equal(after.chat.agentPrompt, "", "the delivered words are not put back into the composer")
  assert.equal(await h.page.evaluate(() => (window as any).__savedDraftBody()), "", "nor into its saved draft")
  assert.equal(await box.inputValue(), "")
  const rowId = `desktop-run-steer:run_A:${intentId}`
  assert.deepEqual(after.chat.localEntries.filter((entry: any) => entry.body === "exact text").map((entry: any) => entry.id), [rowId],
    "one row for the one message, under its own identity")
  const receipts = await h.page.evaluate(() => (window as any).__receipts())
  assert.deepEqual(receipts.filter((receipt: any) => receipt.messageId === intentId).map((receipt: any) => [receipt.state, receipt.hasRetry]),
    [["unconfirmed", true]], "the row says it is not confirmed and offers Send again")
  assert.equal(h.posts.length, 1)

  // Send again on the row: the SAME identity, a lookup only, never a second delivery.
  h.lookupUnknown(false)
  assert.equal(await h.page.evaluate(id => (window as any).__retrySteer(id), intentId), true)
  await h.page.waitForFunction(id => !(window as any).__receipts().some((receipt: any) => receipt.messageId === id && receipt.state === "unconfirmed"),
    intentId, { timeout: 10_000 })
  assert.equal(h.posts.length, 1, "Send again did not deliver the words a second time")
  assert.deepEqual([...new Set(h.lookups.map(lookup => [lookup.action, lookup.messageId].join(":")))], [`reconcile:${intentId}`])
  const confirmed = await h.page.evaluate(() => (window as any).__read())
  assert.equal(confirmed.chat.agentPrompt, "")
  assert.equal(confirmed.chat.localEntries.filter((entry: any) => entry.body === "exact text").length, 1)

  // The same words typed and sent on purpose are a second message with its own identity.
  await box.fill("exact text")
  await h.page.locator("button[type=submit]").click()
  const second = Date.now() + 10_000
  while (h.posts.length < 2 && Date.now() < second) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(h.posts.length, 2)
  assert.notEqual(h.posts[1].messageId, intentId)
  assert.deepEqual(h.errors, []); assert.deepEqual(h.unexpected, [])
})
