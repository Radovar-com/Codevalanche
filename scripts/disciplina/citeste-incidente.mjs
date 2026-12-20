// Read-only engineering view. A report is untrusted, even on the local machine.
// Render only fixed words, bounded counts and UTC timestamps. No free text.
import { closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs'
import path from 'node:path'

const stages = new Map(Object.entries({
  engine: 'motor', window: 'fereastră', renderer: 'pagină', webview: 'WebView2',
  process: 'aplicație', shell: 'aplicație', boot: 'pornire',
}))
const operations = new Map(Object.entries({
  publish_state: 'publicarea stării', accept_connection: 'primirea conexiunilor', observe_listener: 'verificarea conexiunilor',
  heartbeat: 'răspunsul paginii', render: 'afișare', render_frame: 'afișare cadru', graphics: 'grafică',
  browser: 'browser', utility: 'proces auxiliar', plugin: 'extensie', sandbox: 'izolare',
  initialize: 'inițializare', execute: 'execuție', shutdown: 'închidere', dispatch: 'firul ferestrei',
  observe_dispatch: 'verificarea ferestrei', process_event: 'procesul paginii', sidecar: 'proces auxiliar',
  'terminal.conversation': 'terminal', 'user_browser.invoke': 'comandă în browser',
  'user_browser.agent': 'agent în browser', 'user_browser.close': 'închidere browser', open_project: 'deschidere proiect',
  send: 'Trimite', stop: 'Stop', input_refused: 'intrare refuzată', resume: 'reluare',
  reuse_process: 'refolosirea procesului', concurrent: 'operații suprapuse',
}))
const causes = new Map(Object.entries({
  panic: 'panică internă', unexpected_exit: 'proces oprit neașteptat', out_of_memory: 'memorie insuficientă',
  profile_deleted: 'profil șters', launch_failed: 'pornire eșuată', terminated: 'proces oprit',
  crashed: 'proces căzut', unresponsive: 'proces fără răspuns', window_not_responding: 'firul ferestrei nu răspunde',
  heartbeat_missing: 'lipsesc semnalele paginii', long_task: 'operație lungă în pagină', lease_expired: 'stare expirată',
  probe_pending: 'verificare locală fără răspuns', listener_closed: 'server local închis',
}))
const faults = new Map(Object.entries({
  script_load: 'eroare la încărcarea unui script', stylesheet_or_link: 'resursă indisponibilă',
  script_error: 'eroare de script', promise_rejection: 'eroare asincronă netratată',
}))
const steps = new Map(Object.entries({
  execute_requested: 'pregătirea cererii', limits_checked: 'verificarea limitelor',
  worker_dispatched: 'distribuirea lucrării', worker_running: 'pornirea execuției',
  model_requested: 'cererea modelului', model_reserved: 'rezervarea modelului',
  material_prepared: 'pregătirea datelor', launch_planned: 'planificarea lansării',
  actor_launching: 'începerea lansării',
}))
const delivery = new Map(Object.entries({
  written: 'scris pe canal', write_failed: 'scriere eșuată', already_exited: 'proces deja încheiat',
  exit_observed: 'ieșire observată', exit_unconfirmed: 'ieșire neconfirmată', no_target: 'fără proces țintă',
}))
const reply = new Map(Object.entries({
  accepted: 'acceptat', refused: 'refuzat', expired: 'termen depășit', late: 'răspuns întârziat', duplicate: 'răspuns repetat',
}))

function describe(item) {
  const d = item.diagnosis
  const cause = causes.get(d?.cause)
  const parts = [new Date(item.writtenAtMs).toISOString(), stages.get(d?.stage) ?? 'etapă necunoscută',
    operations.get(d?.operation) ?? 'operație necunoscută']
  if (d?.recovered === true && item.reason.endsWith('_recovered')) {
    parts.push('revenire observată')
    if (cause && d.confidence === 'likely') parts.push('probabil ' + cause)
  }
  else if (cause && d?.confidence === 'confirmed') parts.push(cause)
  else if (cause && d?.confidence === 'likely') parts.push('probabil ' + cause)
  else parts.push('cauză necunoscută')
  const ms = item.detail?.silentMs ?? item.detail?.stalledMs ?? item.detail?.lateMs
  if (Number.isSafeInteger(ms) && ms > 0) parts.push(ms + ' ms')
  const fault = faults.get(item.detail?.recentFault)
  if (fault && item.reason === 'page_stall') parts.push('indiciu recent ' + fault)
  const previous = operations.get(d?.prior?.operation)
  if (previous) parts.push('semnal anterior la ' + previous)
  const recent = operations.get(d?.context?.operation)
  if (recent) parts.push('context recent ' + recent)
  if (d?.context?.operation === 'send') {
    const step = steps.get(d.context.slowest)
    const duration = d.context.slowestMs
    if (step && Number.isSafeInteger(duration) && duration > 0) parts.push(step + ' ' + duration + ' ms')
  }
  if (d?.context?.operation === 'stop') {
    const status = delivery.get(d.context.delivery)
    if (status) parts.push(status)
    parts.push(reply.get(d.context.reply) ?? 'răspuns neconfirmat')
  }
  return parts.join(' · ')
}

function readSmallReport(file, time, reason) {
  let fd
  try {
    if (!lstatSync(file).isFile()) return null
    fd = openSync(file, 'r')
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > 4096) return null
    const bytes = Buffer.alloc(stat.size)
    if (readSync(fd, bytes) !== bytes.length) return null
    const item = JSON.parse(bytes.toString('utf8'))
    if (item?.schema !== 'codevalanche-crash-box@1' || item.writtenAtMs !== time || item.reason !== reason || !item.diagnosis) return null
    return describe(item)
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function printLocalReports(dir) {
  // Never discover or open a default profile. Reject UNC and device paths.
  if (!dir || /^[\\/]{2}/u.test(dir) || !path.isAbsolute(dir)) return 2
  try {
    if (!lstatSync(dir).isDirectory()) return 2
    const files = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const match = /^(\d{13})-(?:(\d{2})-)?([a-z_]{1,48})\.json$/u.exec(entry.name)
      if (entry.isFile() && match) files.push({ name: entry.name, time: Number(match[1]), index: Number(match[2] ?? 0), reason: match[3] })
    }
    const newest = files.sort((a, b) => a.time - b.time || a.index - b.index).slice(-10)
    const lines = newest.map(f => readSmallReport(path.join(dir, f.name), f.time, f.reason)).filter(Boolean)
    console.log(lines.length ? lines.join('\n') : 'Nu există rapoarte de diagnostic compatibile.')
    return 0
  } catch {
    return 2
  }
}
