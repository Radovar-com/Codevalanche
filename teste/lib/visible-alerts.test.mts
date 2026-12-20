import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { readableAlerts } from "./visible-alerts.ts"

test("T024: empty accessibility announcements are ignored while readable errors remain failures", async t => {
  const browser = await chromium.launch({ channel: "msedge", headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<div role="alert"></div><div role="alert"> \n\t </div>')
  assert.equal(await readableAlerts(page).count(), 0)
  await page.setContent('<div role="alert"></div><div role="alert">Fișierul nu a putut fi salvat.</div>')
  assert.equal(await readableAlerts(page).count(), 1)
  assert.equal(await readableAlerts(page).textContent(), "Fișierul nu a putut fi salvat.")
})
