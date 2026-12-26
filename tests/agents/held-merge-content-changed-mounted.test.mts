import assert from "node:assert/strict"
import test from "node:test"
import { mountU1a, u1aTask } from "../_helpers/n10U1aMount.mts"

const held = (version: string, merge: object = {}) => u1aTask("a1", "Prețuri", { state: "held", reason: "ignored", branch: "b", target: "main", files: [".env"],
  held: [{ path: ".env", why: "secret" }], heldHash: version, version, whole: true, changed: 2, ...merge }, "merge_held",
  { check: { outcome: "passed", note: null, tests: null, round: 1, evidence: { kind: "command", command: "npm test", exitCode: 0, covers: "Testele trec." } } })

for (const place of ["u1a-side", "u1a-agents"]) test(`a yes given on held files is not used for files that changed after the owner saw them (${place})`, async t => {
  const { page, errors } = await mountU1a(t, { tasks: [held("v1")] })
  page.setDefaultTimeout(5000)
  const card = page.getByTestId(place).locator('[data-merge="held"]')
  const action = (name: string) => card.locator(`[data-action="${name}"]`)
  const sent = () => page.evaluate(() => (window as any).__posts.filter((post: any) => post.body?.taskAction).map((post: any) => [post.body.taskAction, post.body.note]))
  await action("merge_with").waitFor()
  const before = await card.innerText()
  assert.match(before, /Verificat/u)

  // The same card, read again by the engine: nothing new was seen.
  await page.evaluate(task => (window as any).__setTasks([task]), held("v1"))
  assert.equal(await card.innerText(), before)

  // The held file changed; the engine took the new fingerprint by itself.
  await page.evaluate(task => (window as any).__setTasks([task]), held("v2"))
  await action("merge_review").waitFor()
  assert.equal(await action("merge_with").count(), 0, "the content nobody saw cannot be agreed to")
  assert.equal(await action("merge_without").count(), 0)
  assert.equal(await action("merge_decline").count(), 1, "refusing needs no new look")
  assert.notEqual(await card.innerText(), before)
  assert.doesNotMatch(await card.innerText(), /Verificat/u, "the check was on the earlier content")
  assert.deepEqual(await sent(), [])

  await action("merge_review").click()
  await action("merge_with").waitFor()
  // Changed once more after that look: asked again.
  await page.evaluate(task => (window as any).__setTasks([task]), held("v3"))
  await action("merge_review").click()
  assert.deepEqual(await sent(), [], "looking again sends nothing")
  await action("merge_with").click()
  await page.waitForFunction(() => (window as any).__posts.some((post: any) => post.body?.taskAction), undefined, { timeout: 15_000 })
  assert.deepEqual(await sent(), [["merge_with", "v3"]])
  assert.deepEqual(errors, [])
})

for (const place of ["u1a-side", "u1a-agents"]) test(`a double click on Review is not a yes to the merge that takes its place (${place})`, async t => {
  const { page, errors } = await mountU1a(t, { tasks: [held("v1")] })
  page.setDefaultTimeout(5000)
  const card = page.getByTestId(place).locator('[data-merge="held"]')
  await card.locator('[data-action="merge_with"]').waitFor()
  await page.evaluate(task => (window as any).__setTasks([task]), held("v2"))
  await card.locator('[data-action="merge_review"]').dblclick({ delay: 40 })
  // Longer than the bar's wait before an answer leaves.
  await page.evaluate(async () => { for (let i = 0; i < 360; i++) await new Promise(frame => requestAnimationFrame(frame)) })
  assert.deepEqual(await page.evaluate(() => (window as any).__posts.filter((post: any) => post.body?.taskAction)), [])
  assert.equal(await card.locator('[data-action="merge_with"]').count(), 1, "the new look counted")
  assert.deepEqual(errors, [])
})

for (const place of ["u1a-side", "u1a-agents"]) test(`a card opened again after its files changed asks for a new look too (${place})`, async t => {
  const { page, errors } = await mountU1a(t, { tasks: [held("v2", { heldChanged: true })] })
  page.setDefaultTimeout(5000)
  const card = page.getByTestId(place).locator('[data-merge="held"]')
  await card.locator('[data-action="merge_review"]').waitFor()
  assert.equal(await card.locator('[data-action="merge_with"]').count(), 0)
  assert.doesNotMatch(await card.innerText(), /Verificat/u, "the check was on the earlier content")
  await card.locator('[data-action="merge_review"]').click()
  await card.locator('[data-action="merge_with"]').waitFor()
  assert.doesNotMatch(await card.innerText(), /Verificat/u)
  assert.deepEqual(errors, [])
})
