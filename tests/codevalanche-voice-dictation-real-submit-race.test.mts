// Regression: the real Send click and Enter must submit the composed dictation value, with immediate transcription.
import assert from "node:assert/strict"
import test from "node:test"

import { chromium, type Browser, type Page } from "@playwright/test"

import * as sol from "./_helpers/repair-r09/voicePanelBundle.mts"


const SEND = 'form#codevalanche-agent-composer button[type="submit"][aria-label="studio.core.sendMessage"]'
const TEXTAREA = "form#codevalanche-agent-composer textarea"
const ITERATIONS = Number(process.env.REV_ITERATIONS || 6)

async function call<T = unknown>(page: Page, method: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(([name, params]) => (globalThis as any).__v[name](...params), [method, args] as const) as Promise<T>
}

async function once(browser: Browser, script: string, door: "click" | "enter" | "realclick") {
  const page = await browser.newPage()
  try {
    await page.route("http://127.0.0.1/race", (route) => route.fulfill({ contentType: "text/html", body: '<!doctype html><html><body><div id="root"></div></body></html>' }))
    await page.goto("http://127.0.0.1/race")
    await page.addScriptTag({ content: script })
    await page.waitForFunction(() => (globalThis as any).__v && (globalThis as any).__v.enabled('[data-testid="composer-voice-record"]'), undefined, { timeout: 15000 })
    await call(page, "click", '[data-testid="composer-voice-record"]')
    await page.waitForSelector('[data-testid="composer-voice-record"][data-voice-phase="recording"]')
    await call(page, "speech")
    if (door === "click") await call(page, "click", SEND)
    else if (door === "realclick") await page.click(SEND)
    else { await page.focus(TEXTAREA); await page.keyboard.press("End"); await page.keyboard.press("Enter") }
    await page.waitForFunction(() => (globalThis as any).__v.pendingCount() === 1)
    if (Number(process.env.REV_RESOLVE_DELAY_MS || 0) > 0) await page.waitForTimeout(Number(process.env.REV_RESOLVE_DELAY_MS))
    await call(page, "resolve", "from the config file")
    await page.waitForTimeout(300)
    const state = await call<{ runs: { sent: string }[] }>(page, "read")
    return state.runs.map((run) => run.sent)
  } finally {
    await page.close()
  }
}

test("N1-L2 race: Send/Enter during dictation must always carry the dictation", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const bundles = {
    cb: await sol.buildVoicePanelBundle({ entry: sol.voicePanelEntry() }),

  }
  const summary: Record<string, { ok: number; withoutDictation: number; other: string[] }> = {}
  for (const [name, script] of Object.entries(bundles)) {
    for (const door of (process.env.REV_DOORS ? process.env.REV_DOORS.split(",") : ["realclick", "enter"]) as ("click" | "realclick" | "enter")[]) {
      const key = `${name}/${door}`
      const row = summary[key] = { ok: 0, withoutDictation: 0, other: [] }
      for (let index = 0; index < ITERATIONS; index += 1) {
        const sent = await once(browser, script, door)
        if (sent.length === 1 && sent[0] === "A typed from the config file") row.ok += 1
        else if (sent.length === 1 && sent[0] === "A typed") row.withoutDictation += 1
        else row.other.push(JSON.stringify(sent))
      }
    }
  }
  t.diagnostic(`N1 race summary (${ITERATIONS} per row, resolve delay ${process.env.REV_RESOLVE_DELAY_MS || 0} ms): ${JSON.stringify(summary)}`)
  for (const [key, row] of Object.entries(summary)) {
    assert.equal(row.ok, ITERATIONS, `${key}: ${row.withoutDictation} sent WITHOUT the dictation, other=${JSON.stringify(row.other)}`)
  }
})
