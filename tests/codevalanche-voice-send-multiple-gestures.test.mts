// REV-R09b (revizor, NECOMIS) — N1-L2 / H-L2-03: curse pe panoul REAL (aparatul lui Sol, voicePanelBundle din R09b),
// Send/Enter in timpul dictarii: dublu-clic, Enter de doua ori, Enter tinut apasat (repeat), raspuns tarziu, tastare in timpul transcrierii.
// Criteriile din specificatie (N1-L2): exact un mesaj, cu dictarea; niciun mesaj fara dictare; nicio dubla trimitere.
import assert from "node:assert/strict"
import test from "node:test"

import { createRequire } from "node:module"
import type { Browser, Page } from "playwright-core"
import { chromium } from "@playwright/test"

const sol = await import("./_helpers/repair-r09/voicePanelBundle.mts")

const SEND = 'form#codevalanche-agent-composer button[type="submit"][aria-label="studio.core.sendMessage"]'
const TEXTAREA = "form#codevalanche-agent-composer textarea"
const N = Number(process.env.REV_N || 1)

async function call<T = unknown>(page: Page, method: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(([name, params]) => (globalThis as any).__v[name](...params), [method, args] as const) as Promise<T>
}

type Scenario = { name: string; act: (page: Page) => Promise<void>; resolveDelayMs?: number; after?: (page: Page) => Promise<void> }

async function once(browser: Browser, script: string, s: Scenario) {
  const page = await browser.newPage()
  try {
    await page.route("http://127.0.0.1/race", (route) => route.fulfill({ contentType: "text/html", body: '<!doctype html><html><body><div id="root"></div></body></html>' }))
    await page.goto("http://127.0.0.1/race")
    await page.addScriptTag({ content: script })
    await page.waitForFunction(() => (globalThis as any).__v && (globalThis as any).__v.enabled('[data-testid="composer-voice-record"]'), undefined, { timeout: 15000 })
    await call(page, "click", '[data-testid="composer-voice-record"]')
    await page.waitForSelector('[data-testid="composer-voice-record"][data-voice-phase="recording"]')
    await call(page, "speech")
    await s.act(page)
    await page.waitForFunction(() => (globalThis as any).__v.pendingCount() >= 1, undefined, { timeout: 5000 })
    if (s.after) await s.after(page)
    if (s.resolveDelayMs) await page.waitForTimeout(s.resolveDelayMs)
    await call(page, "resolve", "from the config file")
    await page.waitForTimeout(400)
    const state = await call<{ runs: { sent: string }[]; textarea: string | null }>(page, "read")
    return { sent: state.runs.map((run) => run.sent), textarea: state.textarea }
  } finally {
    await page.close()
  }
}

const scenarios: Scenario[] = [
  { name: "control: un singur clic real pe Send", act: (p) => p.click(SEND) },
  { name: "control: un singur clic, transcriere dupa 1500 ms", act: (p) => p.click(SEND), resolveDelayMs: 1500 },
  { name: "dublu-clic pe Send (al doilea in timpul transcrierii)", act: async (p) => { await p.click(SEND) }, after: async (p) => { await p.click(SEND).catch(() => undefined) } },
  { name: "Enter apoi inca un Enter in timpul transcrierii", act: async (p) => { await p.focus(TEXTAREA); await p.keyboard.press("End"); await p.keyboard.press("Enter") }, after: async (p) => { await p.focus(TEXTAREA); await p.keyboard.press("Enter") } },
  { name: "Enter tinut apasat (keydown repeat x3)", act: async (p) => { await p.focus(TEXTAREA); await p.keyboard.press("End"); await p.keyboard.down("Enter") }, after: async (p) => { await p.keyboard.down("Enter"); await p.keyboard.down("Enter"); await p.keyboard.down("Enter"); await p.keyboard.up("Enter") } },
  { name: "tastare ' X' in timpul transcrierii", act: (p) => p.click(SEND), after: async (p) => { await p.focus(TEXTAREA); await p.keyboard.press("End"); await p.keyboard.type(" X") } },
]

test("N1 curse pe panoul real", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const script = await sol.buildVoicePanelBundle({ entry: sol.voicePanelEntry() })
  const report: string[] = []
  const violations: string[] = []
  for (const s of scenarios) {
    const outcomes: string[] = []
    for (let i = 0; i < N; i += 1) {
      const r = await once(browser, script, s)
      outcomes.push(JSON.stringify(r.sent))
      const withoutDictation = r.sent.filter((x) => !x.includes("from the config file"))
      if (withoutDictation.length > 0) violations.push(`${s.name}: mesaj FARA dictare ${JSON.stringify(r.sent)}`)
      if (r.sent.length > 1) violations.push(`${s.name}: ${r.sent.length} mesaje pentru un gest ${JSON.stringify(r.sent)}`)
    }
    report.push(`${s.name}: ${[...new Set(outcomes)].map((o) => `${o} x${outcomes.filter((x) => x === o).length}`).join(" | ")}`)
  }
  console.log(report.join("\n"))
  assert.deepEqual([...new Set(violations)], [])
})
