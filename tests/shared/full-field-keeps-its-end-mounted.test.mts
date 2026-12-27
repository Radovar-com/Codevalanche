import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"

// A real controlled field, typed in with a real keyboard, next to a native one with maxLength.
const entry = `
  import { useState } from "react"
  import { createRoot } from "react-dom/client"
  import { Input } from "@/components/ui/input"
  import { limitTypedScalars } from "@/lib/limitUnicodeScalars.ts"
  function Field() {
    const [text, setText] = useState("")
    return <><Input aria-label="ours" value={text} onChange={event => setText(limitTypedScalars(event.target, 10))}/><output>{text}</output></>
  }
  createRoot(document.getElementById("root")).render(<><Field/><input aria-label="native" maxLength={10}/><input aria-label="source"/></>)
`

test("text typed or pasted into the middle of a full field never removes its end", async t => {
  const bundle = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, charset: "utf8", define: { "process.env": "{}" }, jsx: "automatic", write: false,
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })

  const enter = async (name: string, start: string, from: number, to: number, added: string, paste: boolean) => {
    if (paste) {
      await page.getByLabel("source").fill(added)
      await page.getByLabel("source").press("ControlOrMeta+a")
      await page.keyboard.press("ControlOrMeta+c")
    }
    const field = page.getByLabel(name)
    await field.fill(start)
    await field.evaluate((node: HTMLInputElement, at) => { node.focus(); node.setSelectionRange(at[0]!, at[1]!) }, [from, to])
    if (paste) await page.keyboard.press("ControlOrMeta+v")
    else await page.keyboard.type(added)
    return field.evaluate((node: HTMLInputElement) => [node.value, node.selectionStart, node.selectionEnd])
  }
  for (const [start, from, to, added] of [
    ["abcdefghij", 4, 4, "XY"],
    ["abcdefgh", 4, 4, "WXYZ"],
    ["abcdefghij", 2, 5, "UVWXYZ"],
    ["abcdefghij", 10, 10, "X"],
    ["abcdefghij", 0, 0, "X"],
    ["aaaaaaaaaa", 3, 3, "aa"],
  ] as const) {
    for (const paste of [false, true]) {
      assert.deepEqual(await enter("ours", start, from, to, added, paste), await enter("native", start, from, to, added, paste), `${start} ${added} ${paste}`)
      assert.equal(await page.locator("output").textContent(), await page.getByLabel("ours").inputValue())
    }
  }

  // Counted in characters, which is where the native field differs.
  assert.deepEqual(await enter("ours", "😀".repeat(9), 4, 4, "🌍🌍", true), ["😀😀🌍" + "😀".repeat(7), 6, 6])
  assert.deepEqual(await enter("ours", "😀".repeat(10), 4, 4, "x", false), ["😀".repeat(10), 4, 4])
})
