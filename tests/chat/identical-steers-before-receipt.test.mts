import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { mountSol02SteerRenderer } from "../_helpers/sol02SteerRendererHarness.mts"

test("two explicit identical steers before the first receipt own two ordered intents", async t => {
  const h = await mountSol02SteerRenderer(t, "accepted", { presentation: true })
  const box = h.page.getByRole("textbox"), send = h.page.locator("button[type=submit]")
  await send.click()
  await h.waitForPost()
  assert.equal(await box.inputValue(), "")
  await box.fill("exact text")
  await h.page.evaluate(() => (window as any).__submitFollowUp())
  await h.page.waitForFunction(() => !(window as any).__read().chat.agentPrompt, null, { timeout: 2000 })
  assert.equal(await box.inputValue(), "")
  const before = await h.page.evaluate(() => (window as any).__read())
  h.release()
  const limit = Date.now() + 5000
  while (Date.now() < limit && (await h.page.evaluate(() => (window as any).__read().ui.results)).length < 2)
    await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(before.chat.localEntries.filter((entry: any) => entry.body === "exact text").length, 2)
  assert.equal(h.posts.length, 2)
  assert.notEqual(h.posts[0].messageId, h.posts[1].messageId)
  assert.deepEqual(h.posts.map(post => post.message), ["exact text", "exact text"])
  const after = await h.page.evaluate(() => (window as any).__read())
  assert.deepEqual(after.chat.localEntries.filter((entry: any) => entry.body === "exact text").map((entry: any) => entry.id),
    h.posts.map(post => "desktop-run-steer:run_A:" + post.messageId))
  assert.deepEqual(after.pending, [])
  assert.deepEqual(h.errors, [])
  assert.deepEqual(h.unexpected, [])
})
