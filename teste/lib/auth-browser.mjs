// Deliberately a separate process from Playwright Test: no API step, URL,
// cookie, DOM snapshot, screenshot or video from identity-provider pages is
// sent to the test reporter. Only the isolated application is evidence.
import { chromium } from 'playwright'
import { readFile, writeFile, rename, mkdir, lstat, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { resolveRunTestProfile } from './playlist.mjs'
import { loadPrivateCookies, savePrivateCookies } from './private-auth-cookies.mjs'

export function acceptsAuthRequest(request, owner, seen) {
  if (!request || request.pid !== owner.pid || request.runId !== owner.runId || !Number.isFinite(request.createdAtEpochMs)
      || request.createdAtEpochMs < owner.startedAt || typeof request.requestId !== 'string' || request.requestId.length > 80
      || seen.has(request.requestId) || typeof request.url !== 'string' || request.url.length > 65536) return false
  try {
    const url = new URL(request.url)
    return url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  } catch { return false }
}

/** Fixed booleans only: identity-provider text, URLs and credentials never enter evidence. */
export async function privateAuthPageState(page) {
  return {
    emailField: await page.locator('input[type="email"], input[name="email"]').first().isVisible(),
    passwordField: await page.locator('input[type="password"]').first().isVisible(),
    challenge: await page.locator('#challenge-stage, iframe[src*="challenges.cloudflare.com"]').first().isVisible(),
    continueButton: await page.getByRole('button', { name: /^(?:Continue|Sign in|Log in|Continuă|Conectare)$/iu }).first().isVisible(),
  }
}

async function refuseLinks(root) {
  let current = root
  for (;;) {
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error('private browser path refused') }
    catch (error) { if (error?.code !== 'ENOENT') throw error }
    const parent = path.dirname(current); if (parent === current) break; current = parent
  }
  const pending = [root]
  while (pending.length) {
    const folder = pending.pop()
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name); const info = await lstat(file)
      if (info.isSymbolicLink() || (info.isFile() && info.nlink > 1)) throw new Error('private browser link refused')
      if (info.isDirectory()) pending.push(file)
    }
  }
}

async function runPrivateBrowser() {
  const args = Object.fromEntries(process.argv.slice(2).map(arg => { const index=arg.indexOf('='); return [arg.slice(0,index),arg.slice(index+1)] }))
  const root = resolveRunTestProfile()
  const owner = { pid: Number(args['--owner-pid']), runId: args['--run-id'], startedAt: Number(args['--started-at']) }
  if (!Number.isInteger(owner.pid) || owner.pid < 1 || !/^[a-z0-9_-]{1,80}$/iu.test(owner.runId ?? '') || !Number.isFinite(owner.startedAt)) throw new Error('private browser owner refused')
  let channel = 'msedge'
  try {
    const options=JSON.parse(await readFile(path.join(root,'control/auth-browser-preferences.json'),'utf8'))
    if(options.schema!=='playlist.auth-browser.v1'||!['msedge','chrome'].includes(options.channel)) throw Error('private browser preference refused')
    channel=options.channel
  } catch(error) { if(error.code!=='ENOENT') throw error }
  const browserRoot = path.join(root, channel==='chrome'?'auth-browser-chrome':'auth-browser')
  await mkdir(browserRoot, { recursive: true }); await refuseLinks(browserRoot)
  let context
  let authPage, httpStatus = null, nextObservation = 0, sessionSaved = false
  let stopped = false
  const seen = new Set()
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', data => { if (data.includes('stop')) stopped = true })
  process.stdin.on('end', () => { stopped = true })
  const status = async (state, details = {}) => {
    const destination=path.join(root,'control/auth-browser-status.json')
    const temp=destination+'.'+randomUUID()+'.tmp'
    await writeFile(temp,JSON.stringify({state,pid:owner.pid,runId:owner.runId,...details}),{flag:'wx',mode:0o600})
    await rename(temp,destination)
  }
  const checkpoint = async () => {
    if (!context || sessionSaved) return
    let receipt
    try { receipt = JSON.parse(await readFile(path.join(root, 'control/credentials/account.ready.json'), 'utf8')) }
    catch (error) { if (error.code === 'ENOENT') return; throw error }
    if (receipt.schema !== 'creator-playlist-credential-ready@1' || receipt.kind !== 'account' || receipt.ready !== true
      || receipt.pid !== owner.pid || receipt.runId !== owner.runId || Date.parse(receipt.createdAt) < owner.startedAt) return
    await savePrivateCookies(root, channel, await context.cookies())
    sessionSaved = true
  }
  try {
    while (!stopped) {
      try { process.kill(owner.pid, 0) } catch { break }
      let request
      try { request = JSON.parse(await readFile(path.join(root, 'control/auth-request.json'), 'utf8')) } catch { /* No pending request. */ }
      if (acceptsAuthRequest(request, owner, seen)) {
        seen.add(request.requestId)
        try {
          if (!context) {
            context = await chromium.launchPersistentContext(browserRoot, { channel, headless: args['--interactive'] !== '1' })
            const cookies = await loadPrivateCookies(root, channel)
            if (cookies.length) await context.addCookies(cookies)
          }
          const page = context.pages()[0] ?? await context.newPage()
          const response = await page.goto(request.url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
          authPage = page; httpStatus = response?.status() ?? null
          await status('browser_open')
        } catch { await status('browser_unavailable') }
      }
      if (authPage && Date.now() >= nextObservation) {
        try {
          await checkpoint()
          await status('browser_open', { httpStatus, headless: args['--interactive'] !== '1', sessionSaved, pageState: await privateAuthPageState(authPage) })
        }
        catch { await status('browser_state_unavailable') }
        nextObservation = Date.now() + 1000
      }
      await new Promise(resolve => setTimeout(resolve, 150))
    }
  } finally {
    try { await checkpoint() } catch { /* Failed preparation is never acknowledged. */ }
    await context?.close().catch(() => {})
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPrivateBrowser().catch(() => { process.exitCode = 1 })
}
