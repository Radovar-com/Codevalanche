import assert from "node:assert/strict"
import test, { before, type TestContext } from "node:test"
import { buildFixture, mount } from "../_helpers/codevalancheNewTaskSendFixture.mts"

// Windows, 23 Dec 2026: a new profile, its first conversation (made already, no message in it), words and Enter at once.
// The held message stayed in the box with "Choose the model again" while the picker already named the model.
before(async () => { await buildFixture() }, { timeout: 300_000 })

const BOX = "#codevalanche-agent-composer textarea[aria-haspopup=listbox]"
const READS = ["saved", "models", "permissions"]

async function pressAtOnce(t: TestContext, firstStart: { last: string | null; own?: string; draft?: string }, order: string[], pressAfter: number) {
  const { page, errors } = await mount(t, { firstStart: { ...firstStart, hold: READS } })
  page.setDefaultTimeout(15_000)
  const answer = async (kind: string) => {
    await page.evaluate(kind => { probe.hold[kind] = false; probe.release(kind) }, kind)
    await page.evaluate(() => probe.settled())
  }
  const box = page.locator(BOX).first()
  await box.click()
  for (const kind of order.slice(0, pressAfter)) await answer(kind)
  await page.keyboard.type("First words")
  await page.keyboard.press("Enter")
  await page.evaluate(() => probe.settled())
  for (const kind of order.slice(pressAfter)) await answer(kind)
  const runs = await page.evaluate(() => probe.runs.map(run => [run.conversationId, run.prompt, run.body.engine?.selectedModelId]))
  return { runs, words: await box.inputValue(), text: await page.locator("#codevalanche-agent-composer").innerText(), errors }
}

const orders = [["saved", "models", "permissions"], ["models", "saved", "permissions"], ["models", "permissions", "saved"], ["permissions", "models", "saved"]]
for (const order of orders) for (const pressAfter of [0, 1, 2]) test(`the first words leave by themselves: ${order.join(", ")}, Enter after ${pressAfter} of them`, { timeout: 90_000 }, async t => {
  const { runs, words, text } = await pressAtOnce(t, { last: null }, order, pressAfter)
  assert.deepEqual([runs.length, words], [1, ""], text)
  assert.deepEqual(runs[0]!.slice(0, 2), ["first", "First words"])
  assert.match(String(runs[0]![2]), /gpt-6\.1-terra/)
})

for (const pressAfter of [0, 1, 2]) test(`they go to the model saved as the last one, never to the default: Enter after ${pressAfter} answers`, { timeout: 90_000 }, async t => {
  const { runs, words, text } = await pressAtOnce(t, { last: "codex:gpt-6.1-luna" }, ["models", "permissions", "saved"], pressAfter)
  assert.deepEqual([runs.length, words], [1, ""], text)
  assert.match(String(runs[0]![2]), /gpt-6\.1-luna/)
})

for (const pressAfter of [0, 1, 2]) test(`a conversation with a model of its own never sends them to another: Enter after ${pressAfter} answers`, { timeout: 90_000 }, async t => {
  const { runs, words } = await pressAtOnce(t, { last: null, own: "codex:gpt-6.1-luna" }, ["saved", "models", "permissions"], pressAfter)
  assert.ok(runs.every(run => /gpt-6\.1-luna/.test(String(run[2]))), JSON.stringify(runs))
  assert.equal(words, runs.length ? "" : "First words", "sent once or still in the box")
})

for (const when of ["before", "in"]) test(`they leave across the moment the picker says "Select model": Enter ${when} it`, { timeout: 90_000 }, async t => {
  const { page } = await mount(t, { firstStart: { last: null, hold: READS } })
  page.setDefaultTimeout(15_000)
  const settled = () => page.evaluate(() => probe.settled())
  const box = page.locator(BOX).first()
  await box.click()
  await page.keyboard.type("First words")
  if (when === "before") await page.keyboard.press("Enter")
  // Every label the picker draws; for "in", Enter as that one is drawn.
  await page.evaluate(([selector, press]) => {
    const form = document.querySelector("#codevalanche-agent-composer")!, labels: string[] = (window as any).labels = []
    const look = () => {
      const label = /Loading|Select model|6\.1 Terra/.exec((form as HTMLElement).innerText)?.[0] ?? ""
      if (label === labels.at(-1)) return
      labels.push(label)
      if (press && label === "Select model") document.querySelector(selector as string)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
    }
    look()
    new MutationObserver(look).observe(form, { subtree: true, childList: true, characterData: true, attributes: true })
  }, [BOX, when === "in"] as const)
  for (const kind of ["models", "permissions", "saved"]) {
    await page.evaluate(kind => { probe.hold[kind] = false; probe.release(kind) }, kind)
    await settled()
  }
  const { labels, runs } = await page.evaluate(() => ({ labels: (window as any).labels, runs: probe.runs.map(run => run.prompt) }))
  assert.ok(labels.includes("Select model"), JSON.stringify(labels))
  assert.deepEqual(runs, ["First words"], JSON.stringify(labels))
})

// The words typed at once replace the draft being read; the model saved in it was still the person's choice for this conversation.
for (const order of [["saved", "models", "permissions"], ["models", "permissions", "saved"]]) test(`a model saved in its draft is not swapped for the last one: ${order.join(", ")}`, { timeout: 90_000 }, async t => {
  const { runs, words } = await pressAtOnce(t, { last: "codex:gpt-6.1-terra", draft: "codex:gpt-6.1-luna" }, order, 0)
  assert.ok(runs.every(run => /gpt-6\.1-luna/.test(String(run[2]))), JSON.stringify(runs))
  assert.equal(words, runs.length ? "" : "First words", "sent once or still in the box")
})
