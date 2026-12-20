import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { chromium } from 'playwright'
import { installAccountLoginCapture } from '../lib/private-account-login.mjs'

test('formularul privat transmite datele numai procesului separat, înainte de submit', async () => {
  const root = JSON.parse(await fs.readFile(new URL('../local-settings.json', import.meta.url), 'utf8')).profileRoot
  const folder = await fs.mkdtemp(path.join(root, 'contracts/account-capture-'))
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP }
  process.env.TEMP = folder; process.env.TMP = folder
  let context, captured
  try {
    context = await chromium.launchPersistentContext(path.join(folder, 'browser'), { channel: 'chrome', headless: true })
    await context.exposeBinding('__playlistPrivateAccountCapture', (_source, value) => { captured = value })
    await context.addInitScript(installAccountLoginCapture)
    await context.route('https://fixture.invalid/**', route => route.fulfill({ contentType: 'text/html', body: '<form onsubmit="event.preventDefault()"><input name="email"><input type="password"><button type="submit">Continue</button></form>' }))
    const page = context.pages()[0]
    await page.goto('https://fixture.invalid/login')
    await page.locator('input[name=email]').fill('QA_SUBJECT')
    await page.locator('input[type=password]').fill('FAKE_PRIVATE_VALUE')
    await page.getByRole('button', { name: 'Continue' }).click()
    const digest = value => createHash('sha256').update(value).digest('hex')
    assert.equal(digest(captured?.subject ?? ''), digest('QA_SUBJECT'))
    assert.equal(digest(captured?.password ?? ''), digest('FAKE_PRIVATE_VALUE'))
  } finally {
    captured = null
    await context?.close()
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
})
