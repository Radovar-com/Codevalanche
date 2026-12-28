import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'

const composer = 'textarea[data-codevalanche-keyboard-surface="composer"]'
const probe = 'Bundle benchmark typing probe'

/** One cold start: every script the window receives until five seconds after the composer takes text. */
async function open(browser, origin, route, viewport, inspect) {
  const context = await browser.newContext({ viewport })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const chunks = new Map()
  const pending = []
  page.on('response', response => {
    const url = new URL(response.url())
    if (url.origin === origin && response.status() === 200 && /\.m?js$/u.test(url.pathname)) {
      pending.push(response.body().then(body => chunks.set(url.pathname, body.length)))
    }
  })
  await page.addInitScript(composer => {
    window.__studioBench = { usableMs: null, cls: 0 }
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) if (!entry.hadRecentInput) window.__studioBench.cls += entry.value
    }).observe({ type: 'layout-shift', buffered: true })
    const check = () => {
      const editor = document.querySelector(composer)
      const gate = document.querySelector('[data-testid="codevalanche-studio-boot-gate"]')
      if (editor && editor.getBoundingClientRect().height && !editor.closest('[inert]') &&
          (!gate || !gate.getBoundingClientRect().height)) window.__studioBench.usableMs ??= performance.now()
      requestAnimationFrame(check)
    }
    requestAnimationFrame(check)
  }, composer)
  const response = await page.goto(`${origin}${route}`, { waitUntil: 'domcontentloaded' })
  assert.equal(response.status(), 200)
  const editor = page.locator(composer)
  try {
    await editor.fill(probe, { timeout: 60_000 })
  } catch (error) {
    // Say what the page showed instead of the composer, so a failed run explains itself.
    const shown = await page.evaluate(() => ({ url: location.href, text: document.body?.innerText.slice(0, 1500) ?? '' }))
    console.error('Studio page without a usable composer:', JSON.stringify({ ...shown, pageErrors: errors }, null, 1))
    throw error
  }
  assert.equal(await editor.inputValue(), probe)
  const typingMs = await page.evaluate(() => performance.now())
  await editor.fill('')
  await page.waitForFunction(() => window.__studioBench.usableMs !== null, undefined, { timeout: 60_000 })
  // Capture the whole automatic boot, including chunks loaded by closed dynamic dialogs.
  await page.waitForTimeout(5000)
  await Promise.all(pending)
  await inspect?.(page)
  const metrics = await page.evaluate(() => window.__studioBench)
  await context.close()
  return { usableMs: metrics.usableMs, typingMs, cls: metrics.cls,
    jsBytes: [...chunks.values()].reduce((sum, bytes) => sum + bytes, 0),
    chunks: [...chunks].map(([file, bytes]) => ({ file, bytes })), errors }
}

export async function measureStudioBundle({ origin, route, screenshot }) {
  const browser = await chromium.launch({ headless: true })
  try {
    const viewport = { width: 1280, height: 900 }
    const report = { browser: browser.version(), viewport, samples: [] }
    for (let i = 0; i < 3; i++) {
      report.samples.push(await open(browser, origin, route, viewport, i === 0 ? page => page.screenshot({ path: screenshot }) : undefined))
    }
    report.longConversation = await open(browser, origin, route, viewport, async page => {
      assert.ok(await page.getByTestId('studio-chat-message-assistant').count(), 'long conversation must render actual assistant messages')
    })
    return report
  } finally {
    await browser.close()
  }
}
