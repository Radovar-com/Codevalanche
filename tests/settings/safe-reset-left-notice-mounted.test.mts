import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"
import { CODEVALANCHE_SAFE_RESET_LEFT_STORAGE_KEY as KEY } from "../../app/studio/_components/codevalancheSafeResetLeft.ts"

test("after a restart the Studio names what a reset could not delete, until it is dismissed", async t => {
  const bundle = await build({
    stdin: { loader: "tsx", resolveDir: import.meta.dirname, contents: `
      import {useEffect, useState} from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheSafeResetLeftNotice} from "../../app/studio/_components/CodevalancheSafeResetLeftNotice"
      // Its own effect runs after the notice's: what the notice says is on screen with it.
      function Read() { const [done, setDone] = useState(false); useEffect(() => setDone(true), []); return done ? <output/> : null }
      createRoot(document.querySelector("main")).render(<><CodevalancheSafeResetLeftNotice/><Read/></>)
    ` },
    bundle: true, charset: "utf8", write: false, platform: "browser", jsx: "automatic",
    define: { "process.env": '{"NODE_ENV":"production"}', "process.env.NODE_ENV": '"production"' },
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ locale: "en-US" })
  await page.route("**/*", route => route.request().url() === "http://127.0.0.1/studio"
    ? route.fulfill({ contentType: "text/html", body: "<main></main>" }) : route.fulfill({ status: 404, body: "" }))
  const open = async (saved?: string) => {
    await page.goto("http://127.0.0.1/studio")
    if (saved !== undefined) await page.evaluate(([key, value]) => localStorage.setItem(key!, value!), [KEY, saved])
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    await page.waitForSelector("output", { state: "attached" })
    return page.getByTestId("codevalanche-safe-reset-left-notice")
  }
  assert.equal(await (await open()).count(), 0, "nothing to say without a reset")
  assert.equal(await (await open("not json")).count(), 0)
  assert.match(await (await open('["settings.json"]')).innerText(), /Reset could not delete settings\.json\. Close other programs/u)
  assert.match(await (await open('["a","b","c","d"]')).innerText(), /delete a, b, c…\./u)
  const notice = await open()
  assert.equal(await notice.count(), 1, "it stays over a restart")
  await notice.getByRole("button").click()
  assert.equal(await notice.count(), 0)
  assert.equal(await (await open()).count(), 0, "dismissed for good")
})
