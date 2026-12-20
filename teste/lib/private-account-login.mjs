// Isolated contract utilities. The active Google-manual runner does not load or capture passwords.
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { protectPrivatePayload, unprotectPrivatePayload, privateCookieFile } from './private-auth-cookies.mjs'
import { assertPlainPath } from './report-files.mjs'

function originAllowed(value) {
  try {
    const url = new URL(value)
    return url.origin === value && (url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  } catch { return false }
}
function valid(value) {
  return value?.schema === 'playlist.private-account-login.v1' && originAllowed(value.origin) && originAllowed(value.issuer)
    && typeof value.subject === 'string' && value.subject.length > 0 && value.subject.length <= 320
    && typeof value.password === 'string' && value.password.length > 0 && value.password.length <= 8192
}
export function sealAccountLogin(input) {
  const value = { schema: 'playlist.private-account-login.v1', origin: input.origin, issuer: input.issuer, subject: input.subject, password: input.password }
  if (!valid(value)) throw Error('private_account_fixture_invalid')
  return protectPrivatePayload(JSON.stringify(value))
}
export function openAccountLogin(encoded) {
  const value = JSON.parse(unprotectPrivatePayload(encoded))
  if (!valid(value)) throw Error('private_account_fixture_invalid')
  return value
}
export const loginMatchesOrigin = (value, origin, issuer) => valid(value) && value.origin === origin && value.issuer === issuer

async function fixturePath(root, channel) {
  const directory = path.dirname(await privateCookieFile(root, channel))
  return assertPlainPath(path.join(directory, 'account-login.dpapi'))
}
export async function loadAccountLogin(root, channel) {
  try { return openAccountLogin(await fs.readFile(await fixturePath(root, channel), 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return null; throw Error('private_account_fixture_unavailable') }
}
export async function saveAccountLogin(root, channel, value) {
  const file = await fixturePath(root, channel)
  const encoded = sealAccountLogin(value)
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = file + '.' + randomUUID() + '.tmp'
  await fs.writeFile(temporary, encoded, { flag: 'wx', mode: 0o600 })
  await fs.rename(temporary, file)
}

/** Installed before navigation; submission values cross only a private, unrecorded binding. */
export function installAccountLoginCapture() {
  if (window.__playlistAccountCaptureInstalled) return
  window.__playlistAccountCaptureInstalled = true
  const capture = form => {
    if (!(form instanceof HTMLFormElement)) return
    const password = form.querySelector('input[type="password"]')
    const subject = form.querySelector('input[type="email"], input[name="email"], input[autocomplete="username"]')
    if (!(subject instanceof HTMLInputElement) || !(password instanceof HTMLInputElement) || !subject.value || !password.value) return
    void window.__playlistPrivateAccountCapture({ subject: subject.value, password: password.value }).catch(() => {})
  }
  document.addEventListener('submit', event => capture(event.target), true)
  document.addEventListener('keydown', event => { if (event.key === 'Enter' && event.target instanceof HTMLInputElement) capture(event.target.form) }, true)
  document.addEventListener('click', event => {
    const button = event.target instanceof Element ? event.target.closest('button, input[type="submit"]') : null
    if (button?.type === 'submit') capture(button.form)
  }, true)
}

/** No traces or reporters exist in this separate browser process. Never fills another origin. */
export async function submitSavedAccountLogin(page, value, issuer, onAttempt = () => {}) {
  if (!loginMatchesOrigin(value, new URL(page.url()).origin, issuer)) return false
  const subject = page.locator('input[type="email"], input[name="email"], input[autocomplete="username"]').filter({ visible: true })
  const password = page.locator('input[type="password"]').filter({ visible: true })
  if (await subject.count() !== 1 || await password.count() !== 1) return false
  onAttempt()
  await subject.fill(value.subject)
  await password.fill(value.password)
  await page.getByRole('button', { name: /^(?:Continue|Sign in|Log in|Continuă|Conectare)$/iu }).first().click({ noWaitAfter: true })
  return true
}
