import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildPanelBundle } from "../_helpers/repair-r09/L2/_harness/panelBundle.mts"
import { panelEntrySource } from "../_helpers/repair-r09/L2/_harness/panelEntry.mts"
import { isCodevalancheStudioComposerChoiceKept } from "../../app/studio/_components/codevalancheStudioComposerSubmitGate.ts"

// 23 Dec 2026, Windows: Enter in the first seconds of a start, the composer showing one model
// while the list was read; the words went to another agent, on another account.
const shown = { id: "codex:gpt-d", provider: "codex", source: "live-discovery", modelChoice: { connectionId: "account-a", driverId: "codex", modelId: "gpt-d", harnessId: "codex" } }

async function pressWhileTheListLoads(t: import("node:test").TestContext, modelId: string) {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
  await page.route("http://127.0.0.1/held-send", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }))
  await page.goto("http://127.0.0.1/held-send")
  await page.addScriptTag({ content: await buildPanelBundle({ entry: panelEntrySource({ initialConversation: "conv-B" }) }) })
  await page.waitForSelector("textarea")
  await page.evaluate(id => { const panel = (globalThis as any).__panel; panel.setModelsStatus("loading"); panel.selectModel(id) }, modelId)
  await page.locator("textarea").fill("First words")
  await page.locator("textarea").press("Enter")
  const read = () => page.evaluate(() => { const { runs, errors, prompts } = (globalThis as any).__panel.read(); return { runs: runs.length, errors, words: prompts["conv-B"] } })
  assert.deepEqual(await read(), { runs: 0, errors: [], words: "First words" }, "held while the list loads")
  const settle = async (change: (panel: any, row: unknown) => void) => {
    await page.evaluate(`(${change})(globalThis.__panel, ${JSON.stringify(shown)})`)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    return read()
  }
  return settle
}

test("a held Send leaves for the model it was pressed on, once the list offers it", async t => {
  const settle = await pressWhileTheListLoads(t, shown.id)
  assert.equal((await settle((panel, row) => { panel.offerModel(row); panel.setModelsStatus("ready") })).runs, 1)
})

test("a held Send never leaves for another account's model: the words stay and the person chooses", async t => {
  const settle = await pressWhileTheListLoads(t, shown.id)
  const after = await settle(panel => { panel.selectModel("codex:gpt-b"); panel.setModelsStatus("ready") })
  assert.equal(after.runs, 0, "nothing reaches the agent that was not on screen")
  assert.equal(after.words, "First words")
  assert.equal(after.errors.length, 1, "it says so once")
  // Nothing is sent later by itself either, not even when the first model comes back.
  assert.equal((await settle((panel, row) => { panel.offerModel(row); panel.selectModel("codex:gpt-d") })).runs, 0)
})

test("a Send pressed before any model is on screen confirms none", async t => {
  const settle = await pressWhileTheListLoads(t, "")
  const after = await settle(panel => { panel.selectModel("codex:gpt-b"); panel.setModelsStatus("ready") })
  assert.deepEqual([after.runs, after.errors.length, after.words], [0, 1, "First words"])
})

test("what was on screen may not change; what was still loading may appear", () => {
  const choice = { connectionId: "a", driverId: "anthropic-cli", modelId: "haiku", harnessId: "claude-code" } as const
  const automatic = { kind: "agent_default", connectionId: "a", driverId: "codex", harnessId: "codex" } as const
  const now = { modelId: "claude:haiku", choice, effort: "high", permission: { contractId: "claude-code", value: "plan" } }
  const kept = (shown: Parameters<typeof isCodevalancheStudioComposerChoiceKept>[0], next = {}) => isCodevalancheStudioComposerChoiceKept(shown, { ...now, ...next })
  assert.equal(kept(now), true)
  assert.equal(kept({ modelId: "claude:haiku" }), true, "account, effort and permission still loading")
  assert.equal(kept(now, { choice: { ...choice, connectionId: "b" } }), false, "another account")
  assert.equal(kept(now, { effort: "low" }), false)
  assert.equal(kept(now, { permission: { contractId: "claude-code", value: "bypassPermissions" } }), false)
  assert.equal(kept({ modelId: "claude:haiku" }, { modelId: undefined, choice: automatic }), false, "Automatic of another agent")
  assert.equal(kept({ choice: automatic }, { modelId: undefined, choice: automatic }), true)
  assert.equal(kept({}), false, "a conversation whose own model may still arrive")
  assert.equal(kept({}, { noModelOfItsOwn: true }), true, "New task: the saved model, or the first one ever")
  assert.equal(kept({ modelId: "codex:gpt-b" }, { noModelOfItsOwn: true }), false, "a model shown there is still the one that counts")
})
