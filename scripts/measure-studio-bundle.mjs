import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { chromium } from '@playwright/test'

// Run against a production server with an isolated profile and a seeded conversation.
const origin = process.env.STUDIO_BENCH_ORIGIN || 'http://127.0.0.1:3444'
const seed = JSON.parse(await fs.readFile(process.env.STUDIO_BENCH_SEED, 'utf8'))
const output = process.env.STUDIO_BENCH_OUTPUT
const secret = process.env.CODEVALANCHE_SESSION_SECRET
const launchToken = process.env.CODEVALANCHE_DESKTOP_LAUNCH_TOKEN
assert.ok(secret && launchToken && output, 'Provide session secret, launch token and STUDIO_BENCH_OUTPUT')
const browser = await chromium.launch({ headless: true })
const report = { browser: browser.version(), viewport: { width: 1280, height: 900 }, samples: [], memory: [] }
async function open(route) {
  const context = await browser.newContext({ viewport: report.viewport,
    extraHTTPHeaders: { 'x-codevalanche-desktop-launch-token': launchToken } })
  const claims = { tenantId: 'local-dev', userId: 'local-user', displayName: 'Bundle benchmark',
    email: 'bundle@example.test', groups: [], provider: 'local-dev', source: 'local-dev', sourceVersion: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString() }
  const payload = Buffer.from(JSON.stringify({ claims, jti: crypto.randomUUID(), issuedAtMs: Date.now() })).toString('base64url')
  await context.addCookies([{ name: 'codevalanche_session', url: origin, httpOnly: true, sameSite: 'Lax',
    value: `${payload}.${crypto.createHmac('sha256', secret).update(payload).digest('base64url')}` }])
  const page = await context.newPage()
  // The desktop shell (Rust) answers the session read; `next start` alone has no such route. The benchmark
  // measures the Studio bundle, so it answers that one read with the local session it signed above.
  await page.route('**/api/codevalanche/auth/session', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ ok: true, session: { tenantId: claims.tenantId, userId: claims.userId, displayName: claims.displayName,
      email: claims.email, avatarUrl: null, authProvider: claims.provider, identitySource: claims.source,
      entitlementsSource: claims.source, sourceVersion: null, globalRoles: [], projectRoles: {}, apps: [],
      requestId: 'studio-bundle', identityAdapter: 'desktop-cookie', enterpriseRequired: false } }) }))
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const chunks = new Map()
  const pending = []
  page.on('response', response => {
    const url = new URL(response.url())
    if (url.origin === origin && url.pathname.startsWith('/_next/static/') && url.pathname.endsWith('.js')) {
      pending.push(response.body().then(body => chunks.set(url.pathname, body.length)))
    }
  })
  await page.addInitScript(() => {
    window.__studioBench = { usableMs: null, cls: 0 }
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) if (!entry.hadRecentInput) window.__studioBench.cls += entry.value
    }).observe({ type: 'layout-shift', buffered: true })
    const check = () => {
      const editor = document.querySelector('textarea[data-codevalanche-keyboard-surface="composer"]')
      const gate = document.querySelector('[data-testid="codevalanche-studio-boot-gate"]')
      if (editor && editor.getBoundingClientRect().height && !editor.closest('[inert]') &&
          (!gate || !gate.getBoundingClientRect().height)) window.__studioBench.usableMs ??= performance.now()
      requestAnimationFrame(check)
    }
    requestAnimationFrame(check)
  })
  const response = await page.goto(`${origin}${route}`, { waitUntil: 'domcontentloaded' })
  assert.equal(response.status(), 200)
  const editor = page.locator('textarea[data-codevalanche-keyboard-surface="composer"]')
  try {
    await editor.fill('Bundle benchmark typing probe', { timeout: 60_000 })
  } catch (error) {
    // Say what the page showed instead of the composer, so a failed run explains itself.
    const shown = await page.evaluate(() => ({ url: location.href, text: document.body?.innerText.slice(0, 1500) ?? '' }))
    console.error('Studio page without a usable composer:', JSON.stringify({ ...shown, pageErrors: errors }, null, 1))
    throw error
  }
  assert.equal(await editor.inputValue(), 'Bundle benchmark typing probe')
  const typingMs = await page.evaluate(() => performance.now())
  await editor.fill('')
  await page.waitForFunction(() => window.__studioBench.usableMs !== null, undefined, { timeout: 60_000 })
  // Capture the whole automatic boot, including chunks loaded by closed dynamic dialogs.
  await page.waitForTimeout(5000)
  await Promise.all(pending)
  const metrics = await page.evaluate(() => window.__studioBench)
  return { context, page, result: { route: route.replace(seed.id, ':workspace').replace(seed.conversationId, ':conversation'),
    usableMs: metrics.usableMs, typingMs, cls: metrics.cls, jsBytes: [...chunks.values()].reduce((a, b) => a + b, 0),
    chunks: [...chunks].map(([file, bytes]) => ({ file, bytes })), errors } }
}
try {
  const startupRoute = `/studio?workspaceId=${seed.id}&conversationId=${seed.conversationId}`
  for (let i = 0; i < 3; i++) {
    const { context, page, result } = await open(startupRoute)
    report.samples.push(result)
    if (i === 0) await page.screenshot({ path: `${output}.png` })
    await context.close()
  }
  const { context, page, result } = await open(`/studio?workspaceId=${seed.id}&conversationId=${seed.conversationId}`)
  report.longConversation = result
  assert.ok(await page.getByTestId('studio-chat-message-assistant').count(), 'long conversation must render actual assistant messages')
  const cdp = await context.newCDPSession(page)
  await cdp.send('Performance.enable')
  const started = Date.now()
  for (let minute = 0; minute <= Number(process.env.STUDIO_BENCH_MINUTES ?? 10); minute++) {
    if (minute) await page.waitForTimeout(60_000)
    const heap = await cdp.send('Runtime.getHeapUsage')
    const dom = await cdp.send('Memory.getDOMCounters')
    report.memory.push({ minute, elapsedMs: Date.now() - started, ...heap, ...dom })
    await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n')
    console.log(JSON.stringify({ minute, usedSize: heap.usedSize, nodes: dom.nodes }))
  }
  await context.close()
  assert.deepEqual(report.samples.flatMap(sample => sample.errors).concat(result.errors), [], 'no browser exceptions')
} finally {
  await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n')
  await browser.close()
}
