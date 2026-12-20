// Playwright cookie state, protected by Windows CurrentUser DPAPI; never a plaintext storageState file.
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { assertPlainPath } from './report-files.mjs'
import { resolveRunTestProfile } from './playlist.mjs'

function transform(action, input) {
  if (process.platform !== 'win32' || typeof input !== 'string' || input.length > 4 * 1024 * 1024) throw Error('private_browser_storage_refused')
  const method = action === 'protect' ? 'Protect' : 'Unprotect'
  const script = `$ErrorActionPreference="Stop";try{Add-Type -AssemblyName System.Security;$b=[Convert]::FromBase64String([Console]::In.ReadToEnd());$o=[Security.Cryptography.ProtectedData]::${method}($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Out.Write([Convert]::ToBase64String($o));[Array]::Clear($b,0,$b.Length);[Array]::Clear($o,0,$o.Length)}catch{exit 1}`
  const result = spawnSync(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { input: action === 'protect' ? Buffer.from(input, 'utf8').toString('base64') : input, encoding: 'utf8', windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 })
  if (result.status !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(result.stdout)) throw Error('private_browser_storage_failed')
  return action === 'protect' ? result.stdout : Buffer.from(result.stdout, 'base64').toString('utf8')
}
export const protectPrivatePayload = input => transform('protect', input)
export const unprotectPrivatePayload = input => transform('unprotect', input)

export async function privateCookieFile(root, channel) {
  if (!['chrome', 'msedge'].includes(channel)
    || path.resolve(root).toLowerCase() !== path.resolve(resolveRunTestProfile()).toLowerCase()) throw Error('private_browser_profile_refused')
  return assertPlainPath(path.join(root, 'control/credentials', `browser-${channel}.dpapi`))
}

export async function loadPrivateCookies(root, channel) {
  let encoded
  try { encoded = await fs.readFile(await privateCookieFile(root, channel), 'utf8') }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
  const value = JSON.parse(unprotectPrivatePayload(encoded))
  if (value.schema !== 'playlist.private-browser-cookies.v1' || value.channel !== channel || !Array.isArray(value.cookies)) throw Error('private_browser_state_refused')
  return value.cookies
}

export async function savePrivateCookies(root, channel, cookies) {
  if (!Array.isArray(cookies) || cookies.length === 0) throw Error('private_browser_cookies_missing')
  const file = await privateCookieFile(root, channel)
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const encrypted = protectPrivatePayload(JSON.stringify({ schema: 'playlist.private-browser-cookies.v1', channel, cookies }))
  const temporary = file + '.' + randomUUID() + '.tmp'
  await fs.writeFile(temporary, encrypted, { flag: 'wx', mode: 0o600 })
  await fs.rename(temporary, file)
}
