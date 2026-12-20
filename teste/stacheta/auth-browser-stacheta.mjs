// Browserul privat de autentificare al ștachetei: aceeași logică ca teste/lib/auth-browser.mjs,
// dar pe profilul izolat al rulării (--profile-root), nu pe profilul serial comun.
// Paginile furnizorului de identitate nu ajung în dovezi: nu se fac capturi, nu se scriu URL-uri sau cookie-uri.
import { chromium } from 'playwright'
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { acceptsAuthRequest } from '../lib/auth-browser.mjs'

const args = Object.fromEntries(process.argv.slice(2).map(arg => { const i = arg.indexOf('='); return [arg.slice(0, i), arg.slice(i + 1)] }))
const root = args['--profile-root']
const owner = { pid: Number(args['--owner-pid']), runId: args['--run-id'], startedAt: Number(args['--started-at']) }

// ---- Aprobarea automată a paginii Codevalanche de autorizare (oprită implicit) ----
// Numai gazda și calea exacte; nu tastează nimic, nu alege conturi, apasă un singur buton de aprobare.
const APPROVAL_HOST = 'codevalanche.com'
const APPROVAL_PATHS = new Set(['/account/authorize', '/account/authorize/'])
const APPROVE_LABEL = /^\s*(allow|authorize|approve|continue|permite|autorizează|aprobă|continuă)\s*$/iu

export function isDedicatedBarProfile(folder) {
  const parts = path.resolve(folder).split(/[\\/]+/u).map(part => part.toLowerCase())
  return parts.at(-1) === 'profil-chrome' && parts.at(-2) === '_stacheta'
}

export function isApprovalPage(href) {
  try { const url = new URL(href); return url.protocol === 'https:' && url.host === APPROVAL_HOST && APPROVAL_PATHS.has(url.pathname) } catch { return false }
}

async function approve(page, status) {
  // Only host + path in the status (no query, no title, no screenshot).
  const where = () => { try { const url = new URL(page.url()); return url.host + url.pathname } catch { return null } }
  const refuse = async motiv => { await status('aprobare_refuzata', { motiv, page: where() }); return false }
  await page.waitForLoadState('domcontentloaded').catch(() => {})
  if (!isApprovalPage(page.url())) return refuse('pagina nu mai e codevalanche.com/account/authorize')
  const passwords = page.locator('input[type="password"]')
  if (await passwords.count()) {
    const visible = await passwords.first().isVisible().catch(() => false)
    return refuse(`pagina cere o parolă (${visible ? 'câmp vizibil' : 'câmp ascuns'}); robotul nu tastează parole`)
  }
  const buttons = page.getByRole('button', { name: APPROVE_LABEL })
  const count = await buttons.count()
  if (count !== 1) return refuse(`aștepta exact un buton de aprobare, a găsit ${count}`)
  // A doua verificare chiar înainte de clic: aceeași gazdă și cale.
  if (!isApprovalPage(page.url())) return refuse('pagina s-a schimbat înainte de clic')
  await buttons.click()
  await status('aprobare_trimisa', { page: APPROVAL_HOST + new URL(page.url()).pathname })
  return true
}

async function main() {
  if (!root || !path.isAbsolute(root) || !Number.isInteger(owner.pid) || owner.pid < 1) throw new Error('owner refused')
  // Cu --browser-root (STACHETA_CONT_BROWSER) se folosește direct folderul Chrome dedicat ștachetei, fără copie;
  // altfel un folder gol în profilul izolat al rulării.
  const browserRoot = args['--browser-root'] || path.join(root, 'auth-browser')
  const chrome = Boolean(args['--browser-root'])
  await mkdir(browserRoot, { recursive: true })
  let stopped = false
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', data => { if (String(data).includes('stop')) stopped = true })
  process.stdin.on('end', () => { stopped = true })
  const status = async (state, details = {}) => {
    const destination = path.join(root, 'control/auth-browser-status.json')
    const temp = destination + '.' + randomUUID() + '.tmp'
    await writeFile(temp, JSON.stringify({ state, pid: owner.pid, runId: owner.runId, ...details }), { flag: 'wx' })
    await rename(temp, destination)
  }
  const seen = new Set()
  let context
  let lastPage = '', lastPageCheck = 0, approvedOnce = false
  // Aprobare automată (STACHETA_APROBARE_AUTOMATA=1): OPRITĂ implicit. Merge numai pe folderul Chrome dedicat
  // ștachetei; altfel refuză zgomotos, înainte de a deschide ceva.
  const autoApprove = args['--aprobare-automata'] === '1'
  if (autoApprove && !isDedicatedBarProfile(browserRoot)) {
    await status('aprobare_refuzata', { motiv: 'aprobarea automată merge numai pe folderul Chrome al ștachetei (_stacheta\\profil-chrome)' })
    throw new Error('auto-approve refused outside the bar profile')
  }
  try {
    while (!stopped) {
      try { process.kill(owner.pid, 0) } catch { break }
      let request
      try { request = JSON.parse(await readFile(path.join(root, 'control/auth-request.json'), 'utf8')) } catch { /* nicio cerere */ }
      if (acceptsAuthRequest(request, owner, seen)) {
        seen.add(request.requestId)
        try {
          // Chrome cu contul Google: mereu vizibil (Google refuză browserele headless) și fără steagul de automatizare.
          context ??= await chromium.launchPersistentContext(browserRoot, chrome
            ? { channel: 'chrome', headless: false, ignoreDefaultArgs: ['--enable-automation'], args: ['--disable-blink-features=AutomationControlled'] }
            : { channel: 'msedge', headless: args['--interactive'] !== '1' })
          const page = context.pages()[0] ?? await context.newPage()
          const response = await page.goto(request.url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
          await status('browser_open', { httpStatus: response?.status() ?? null })
        } catch { await status('browser_unavailable') }
      }
      // Diagnostic without secrets: only the host and path of the page the sign-in is waiting on
      // (no query, no title, no screenshot), so a stuck S2 says where it stopped.
      if (context && Date.now() - lastPageCheck > 3000) {
        lastPageCheck = Date.now()
        try {
          const where = context.pages().map(page => { const url = new URL(page.url()); return url.protocol.startsWith('http') ? url.host + url.pathname : url.protocol }).join(' | ')
          if (where !== lastPage) { lastPage = where; await status('browser_open', { page: where }) }
          if (autoApprove && !approvedOnce) {
            const page = context.pages().find(candidate => isApprovalPage(candidate.url()))
            if (page) { approvedOnce = true; await approve(page, status) }
          }
        } catch { /* pagina se schimbă */ }
      }
      await new Promise(resolve => setTimeout(resolve, 150))
    }
  } finally { await context?.close().catch(() => {}) }
}
// Rulează numai ca proces (pornit de aplicatie.ts); importul pentru verificări nu pornește bucla.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => { process.exitCode = 1 })
