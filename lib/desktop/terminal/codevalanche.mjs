#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import { createHash } from 'node:crypto'
import messages from './messages.json' with { type: 'json' }

const argv = process.argv.slice(2)
const profile = argv[0] === '--profile' ? argv.splice(0, 2)[1] : process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR || (process.platform === 'win32' ? path.join(process.env.APPDATA || os.homedir(), 'creator-desktop') : process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Application Support/creator-desktop') : path.join(os.homedir(), '.creator-desktop'))
let locale = Intl.DateTimeFormat().resolvedOptions().locale
try { const settings = JSON.parse(await readFile(path.join(profile, 'settings.json'), 'utf8')); if (settings.localization?.uiLocale !== 'system') locale = settings.localization?.uiLocale || locale } catch { /* OS language remains available. */ }
// This standalone entry ships with messages.json only. Match Studio's
// language family and script rules even when the OS supplies a regional tag.
function terminalLanguage(value) {
  try {
    const { language, region, script } = new Intl.Locale(value.trim().replaceAll('_', '-'))
    if (language === 'zh') {
      if (script === 'Hans' || script === 'Hant') return 'zh-' + script
      return ['TW', 'HK', 'MO'].includes(region) ? 'zh-Hant' : 'zh-Hans'
    }
    if (language === 'pt') return 'pt-BR'
    return Object.hasOwn(messages, language) ? language : 'en'
  } catch {
    return 'en'
  }
}
const language = terminalLanguage(locale)
const t = key => messages[language][key] || messages.en[key]
const clean = value => String(value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 160)
const fail = key => { throw new Error(t(key)) }
async function json(file) { return JSON.parse(await readFile(file, 'utf8')) }

function request(session, route, body) {
  return new Promise((resolve, reject) => {
    const bytes = body === undefined ? undefined : JSON.stringify(body)
    const req = http.request(new URL(route, session.origin), { method: bytes === undefined ? 'GET' : 'POST', agent: false,
      headers: { 'x-codevalanche-desktop-launch-token': session.token, ...(bytes === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(bytes) }) } }, res => {
      let size = 0; const chunks = []
      res.on('data', chunk => { size += chunk.length; if (size > 4 * 1024 * 1024) { res.destroy(); reject(new Error(t('failed'))) } else chunks.push(chunk) })
      res.on('error', () => reject(new Error(t('failed'))))
      res.on('end', () => {
        if (res.statusCode === 401 || res.statusCode === 403) return reject(new Error(t('auth')))
        // Redirects are never followed and error bodies never enter terminal output.
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(t('failed')))
        try { const data = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (data.ok !== true) throw Error(); resolve(data) } catch { reject(new Error(t('failed'))) }
      })
    })
    req.setTimeout(8000, () => req.destroy(new Error('timeout')))
    req.on('error', () => reject(new Error(t('stopped'))))
    req.end(bytes)
  })
}

try {
  const [command, argument] = argv
  if (!(['status', 'list'].includes(command) && argv.length === 1 || command === 'new' && argv.length === 2 && argument.trim() && argument.length <= 100000 || command === 'open' && argv.length === 2 && /^[1-9][0-9]{0,2}$/u.test(argument))) fail('usage')
  let session
  try { session = await json(path.join(profile, 'auth/terminal-session.json')) } catch { fail('stopped') }
  if (typeof session.token !== 'string' || !/^[a-f0-9]{64}$/u.test(session.token)) fail('auth')
  let origin
  try { origin = new URL(session.origin) } catch { fail('auth') }
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || !origin.port || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) fail('auth')
  const sessionFingerprint = createHash('sha256').update(session.token).digest('hex')
  const api = (route, body) => request(session, '/api/codevalanche-desktop/terminal/api' + route, body)
  const open = body => request(session, '/api/codevalanche-desktop/terminal/open', body)
  if (command === 'status') {
    const data = await api('/codevalanche-desktop/agent/running')
    if (!Array.isArray(data.runs)) fail('failed')
    const live = new Set(data.runs.filter(run => run.liveness === 'live').map(run => JSON.stringify([run.workspaceId,run.conversationId])))
    console.log(`${t('running')} ${t('active')} ${live.size}`)
  } else if (command === 'list') {
    const { workspaces } = await api('/codevalanche/workspaces')
    if (!Array.isArray(workspaces)) fail('failed')
    const { runs } = await api('/codevalanche-desktop/agent/running')
    if (!Array.isArray(runs)) fail('failed')
    const rows = []
    for (const workspace of workspaces) {
      const { conversations } = await api(`/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/conversations`)
      if (!Array.isArray(conversations)) fail('failed')
      for (const row of conversations) rows.push({ workspaceId: workspace.id, conversationId: row.id, title: row.title, updatedAt: row.updatedAt,
        state: (() => { const run = runs.find(run => run.workspaceId === workspace.id && run.conversationId === row.id); return !run ? 'inactive' : run.liveness === 'stale' ? 'stale' : run.needsAttention || run.status?.startsWith('waiting_') ? 'waiting' : run.status === 'cancel_requested' ? 'stopping' : run.liveness === 'live' && ['running','running_external_agent'].includes(run.status) ? 'working' : 'unknown' })() })
    }
    rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || a.conversationId.localeCompare(b.conversationId))
    const recent = rows.slice(0, 20)
    // A new launch invalidates old numbers rather than opening a different thread.
    const file = path.join(profile, 'terminal-list.json')
    const { writeFileAtomicDurable } = await import('../../../desktop/bridge/durable-file-io.mjs')
    const snapshot = JSON.stringify({ origin: session.origin, fingerprint: sessionFingerprint, rows: recent })
    await writeFileAtomicDurable(file, snapshot, { mode: 0o600 })
    if (!recent.length) console.log(t('empty'))
    recent.forEach((row, index) => console.log(`${index + 1}. ${clean(row.title)} — ${t(row.state)}`))
  } else if (command === 'open') {
    let saved
    try { saved = await json(path.join(profile, 'terminal-list.json')) } catch { fail('listFirst') }
    if (saved.fingerprint !== sessionFingerprint || saved.origin !== session.origin || !Array.isArray(saved.rows) || !saved.rows[Number(argument) - 1]) fail('listFirst')
    const row = saved.rows[Number(argument) - 1]
    const verified = await api(`/codevalanche/workspaces/${encodeURIComponent(row.workspaceId)}/conversations/${encodeURIComponent(row.conversationId)}`)
    if (verified.conversation?.id !== row.conversationId) fail('failed')
    await open({ workspaceId: row.workspaceId, conversationId: row.conversationId })
    console.log(t('opened'))
  } else {
    const rootDir = await (await import('node:fs/promises')).realpath(process.cwd())
    const { workspaces } = await api('/codevalanche/workspaces')
    if (!Array.isArray(workspaces)) fail('failed')
    let workspace = workspaces.find(row => process.platform === 'win32' ? row.rootDir.toLowerCase() === rootDir.toLowerCase() : row.rootDir === rootDir)
    if (!workspace) ({ workspace } = await api('/codevalanche/workspaces', { name: path.basename(rootDir) || 'Codevalanche', rootDir, fidelityMode: 'close' }))
    const { conversation } = await api(`/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/conversations`, { initialPrompt: argument })
    await open({ workspaceId: workspace.id, conversationId: conversation.id, text: argument })
    console.log(t('created'))
  }
} catch (error) {
  console.error(Object.values(messages).some(bundle => Object.values(bundle).includes(error.message)) ? error.message : t('failed'))
  process.exitCode = 1
}
