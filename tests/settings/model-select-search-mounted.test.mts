// The lists of models in forms open on a search: automations, a project's agents
// and the check of an AI connection share one control.
import assert from "node:assert/strict"
import test, { after, before, type TestContext } from "node:test"
import { build } from "esbuild"
import { chromium, type Browser } from "@playwright/test"

let browser: Browser
let script = ""
before(async () => {
  const result = await build({
    stdin: { loader: "tsx", resolveDir: import.meta.dirname, contents: `
      import { useState } from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioModelSelect } from "../../app/studio/_components/CodevalancheStudioModelSelect"
      const many = ["Claude Opus 5.6", "Claude Sonnet 5.6", "GPT-6.2 Sol", "GPT-6.1 Terra", "Gemini Helium", "Qwen4 32B", "Mistral Large", "Kimi K3"]
      function Form({ names }) {
        const [value, setValue] = useState("same")
        return <form onSubmit={(event) => { event.preventDefault(); window.submitted = true }}>
          <CodevalancheStudioModelSelect value={value} onValueChange={setValue} aria-label="Model" testId="model"
            first={[{ value: "same", label: "Same as the Coordinator", texts: ["Same as the Coordinator"] }]}
            models={names.map((name) => ({ value: name, label: name, texts: [name, name.startsWith("Claude") ? "Anthropic" : null] }))}>
            {value === "same" ? "Same as the Coordinator" : value}
          </CodevalancheStudioModelSelect>
          <button>Save</button>
        </form>
      }
      window.show = (count) => createRoot(document.querySelector("main")).render(<Form names={many.slice(0, count)} />)
    ` },
    bundle: true, charset: "utf8", write: false, platform: "browser", jsx: "automatic",
    define: { "process.env": '{"NODE_ENV":"production"}', "process.env.NODE_ENV": '"production"' },
  })
  script = result.outputFiles[0]!.text
  browser = await chromium.launch({ headless: true })
})
after(async () => { await browser?.close() })

async function show(t: TestContext, count: number) {
  const page = await browser.newPage({ locale: "en-US" })
  t.after(() => page.close())
  page.setDefaultTimeout(8_000)
  await page.setContent("<main></main>")
  await page.addScriptTag({ content: script })
  await page.evaluate((count) => (window as unknown as { show(count: number): void }).show(count), count)
  return { page, model: page.getByTestId("model"), rows: () => page.getByRole("menuitemradio").allInnerTexts() }
}

test("a long list of models opens on its search, finds words in any order, and Enter picks without sending the form", async (t) => {
  const { page, model, rows } = await show(t, 8)
  // The label names the control; what is chosen is said after it.
  assert.equal(await model.evaluate((button) => document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent), "Same as the Coordinator")
  await model.click()
  const search = page.getByRole("searchbox")
  await search.waitFor()
  assert.equal(await search.evaluate((field) => field === document.activeElement), true)
  assert.equal((await rows()).length, 9)
  await page.keyboard.type("5.6 anthropic")
  assert.deepEqual(await rows(), ["Claude Opus 5.6", "Claude Sonnet 5.6"])
  await search.fill("gpt 6.1")
  await page.keyboard.press("Enter")
  await page.getByRole("menu").waitFor({ state: "detached" })
  assert.equal(await model.innerText(), "GPT-6.1 Terra")
  assert.equal(await page.evaluate(() => "submitted" in window), false)
  await model.click()
  await search.waitFor()
  assert.deepEqual((await rows()).slice(0, 3), ["Same as the Coordinator", "GPT-6.1 Terra", "Claude Opus 5.6"], "the chosen model is near the top")
  await search.fill("nothing like this")
  assert.equal(await page.getByRole("status").innerText(), "No models found.")
})

test("a list short enough to see whole opens without a search, and letters still move in it", async (t) => {
  const { page, model, rows } = await show(t, 3)
  await model.focus()
  await page.keyboard.press("Enter")
  await page.getByRole("menu").waitFor()
  assert.equal(await page.getByRole("searchbox").count(), 0)
  assert.equal((await rows()).length, 4)
  await page.keyboard.type("gpt")
  // The menu moves its focus a moment after the letters.
  await page.waitForFunction(() => document.activeElement?.textContent === "GPT-6.2 Sol")
  await page.keyboard.press("Enter")
  await page.getByRole("menu").waitFor({ state: "detached" })
  assert.equal(await model.innerText(), "GPT-6.2 Sol")
})
