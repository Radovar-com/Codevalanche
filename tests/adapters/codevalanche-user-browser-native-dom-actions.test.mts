import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test from "node:test"
import { chromium } from "@playwright/test"

test("the native browser DOM program snapshots, types, clicks and refuses stale or expired actions", async t => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent(`<label for="name">Name</label><input id="name"><button id="submit">Submit</button><button disabled>Disabled</button><input hidden><output id="result">Ready</output>
    <script>window.clicks=0;document.querySelector('#submit').onclick=()=>{window.clicks++;document.querySelector('#result').textContent='Submitted: '+document.querySelector('#name').value+' | clicks='+window.clicks};</script>`)
  const program = await fs.readFile("desktop/src-tauri/src/window/user_browser_agent.js", "utf8")
  const run = async (request: Record<string, unknown>) => page.evaluate(source => (0, eval)(source), program.replace("__REQUEST__", JSON.stringify({
    agentKey: "__native_agent_test", deadlineMs: Date.now() + 15_000, ...request,
  })))
  const first = await run({ action: "snapshot", snapshotId: "first" })
  assert.equal(first.ok, true)
  assert.equal(first.result.elements.length, 3)
  assert.equal((await run({ action: "snapshot", snapshotId: "unapproved", expectedUrl: "https://another-origin.test/" })).error, "user_browser_agent_site_changed")
  const name = first.result.elements.find((item: { name: string }) => item.name === "Name")
  const literal = "literal <script> & text"
  assert.equal((await run({ action: "type", snapshotId: "first", ref: name.ref, text: literal })).ok, true)
  assert.equal(await page.locator("#name").inputValue(), literal)
  assert.equal((await run({ action: "type", snapshotId: "first", ref: name.ref, text: "must not repeat" })).error, "user_browser_agent_snapshot_stale")
  const second = await run({ action: "snapshot", snapshotId: "second" })
  const submit = second.result.elements.find((item: { name: string }) => item.name === "Submit")
  const clicked = await run({ action: "click", snapshotId: "second", ref: submit.ref })
  assert.equal(clicked.ok, true)
  assert.equal(await page.locator("#result").textContent(), `Submitted: ${literal} | clicks=1`)
  // 23 Oct (tab 6): the cursor is no longer drawn in the page's own world; the
  // action hands back where it happened and the shell draws it from an isolated
  // world (tests/codevalanche-user-browser-agent-overlay.test.mts).
  assert.equal(await page.locator("[data-codevalanche-agent-cursor]").count(), 0)
  const box = await page.locator("#submit").evaluate(element => element.getBoundingClientRect().toJSON())
  assert.deepEqual(clicked.result.target, { x: Math.round(box.left * 2) / 2, y: Math.round(box.top * 2) / 2, width: Math.round(box.width * 2) / 2, height: Math.round(box.height * 2) / 2, frame: false })
  const third = await run({ action: "snapshot", snapshotId: "third" })
  await page.locator("#submit").evaluate(element => { element.textContent = "A different action" })
  assert.equal((await run({ action: "click", snapshotId: "third", ref: third.result.elements.find((item: { name: string }) => item.name === "Submit").ref })).error, "user_browser_agent_ref_stale")
  const fourth = await run({ action: "snapshot", snapshotId: "fourth" })
  const target = fourth.result.elements.find((item: { name: string }) => item.name === "A different action")
  assert.equal((await run({ action: "click", snapshotId: "fourth", ref: target.ref, deadlineMs: 0 })).error, "user_browser_agent_timeout")
  assert.equal(await page.evaluate(() => (window as unknown as { clicks: number }).clicks), 1)
})

for (const action of ["click", "type"] as const) {
  test(`ASTRA-27: native ${action} refuses A's reference after long-URL navigation and allows a fresh B snapshot`, async t => {
    const browser = await chromium.launch({ headless: true })
    t.after(() => browser.close())
    const page = await browser.newPage()
    const prefix = "https://example.com/" + "shared-segment/".repeat(12)
    await page.route("https://example.com/**", route => route.fulfill({ contentType: "text/html", body:
      '<input aria-label="Name"><button onclick="window.clicks++">Send</button><script>window.clicks=0</script>',
    }))
    const program = await fs.readFile("desktop/src-tauri/src/window/user_browser_agent.js", "utf8")
    const run = (request: Record<string, unknown>) => page.evaluate(source => (0, eval)(source), program.replace("__REQUEST__", JSON.stringify({
      agentKey: "__native_agent_astra27", deadlineMs: Date.now() + 15_000, ...request,
    })))
    await page.goto(prefix + "page-a")
    const first = await run({ action: "snapshot", snapshotId: "A" })
    const ref = first.result.elements.find((element: { name: string }) => element.name === (action === "click" ? "Send" : "Name")).ref
    await page.goto(prefix + "page-b")
    assert.equal((await run({ action, snapshotId: "A", ref, text: "stale A" })).error, "user_browser_agent_snapshot_stale")
    assert.equal(await page.locator("input").inputValue(), "")
    assert.equal(await page.evaluate(() => (window as any).clicks), 0)
    const second = await run({ action: "snapshot", snapshotId: "B" })
    assert.equal(second.result.url, prefix + "page-b")
    assert.equal((await run({ action, snapshotId: "B", ref, text: "fresh B" })).ok, true)
    assert.equal(await page.locator("input").inputValue(), action === "type" ? "fresh B" : "")
    assert.equal(await page.evaluate(() => (window as any).clicks), action === "click" ? 1 : 0)
  })
}
