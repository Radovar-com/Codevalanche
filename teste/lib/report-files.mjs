import fs from 'node:fs/promises'
import path from 'node:path'
import { isPlaylistSet, resolveRunTestProfile } from './playlist.mjs'
import { playlistLane, selectedLaneRows } from './lanes.mjs'
import { buildRunReport, redactEvidence, renderRomanianReport } from './report.mjs'
import { readRunQuarantine } from './carantina.mjs'
import { randomUUID } from 'node:crypto'

export async function assertPlainPath(candidate) {
  let current = path.resolve(candidate)
  while (true) {
    try {
      const metadata = await fs.lstat(current)
      if (metadata.isSymbolicLink() || (metadata.isFile() && metadata.nlink > 1)) throw new Error('O cale de dovezi conține o legătură sau o redirecționare.')
    }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return path.resolve(candidate)
}

export function runEnvironment(env = process.env) {
  const runId = env.PLAYLIST_RUN_ID
  if (!runId || !/^[a-z0-9_-]{1,80}$/iu.test(runId)) throw new Error('Identificarea rulării lipsește sau nu este validă.')
  const profileRoot = resolveRunTestProfile(env)
  if (env.PLAYLIST_PROFILE_ROOT && path.resolve(env.PLAYLIST_PROFILE_ROOT).toLowerCase() !== path.resolve(profileRoot).toLowerCase()) throw new Error('Profilul raportului nu este profilul separat de test.')
  const stage = path.join(profileRoot, 'artifacts', runId)
  if (env.PLAYLIST_STAGE_DIR && path.resolve(env.PLAYLIST_STAGE_DIR).toLowerCase() !== path.resolve(stage).toLowerCase()) throw new Error('Stagingul trebuie să aparțină exact acestei rulări din profilul de test.')
  const set = env.PLAYLIST_SET ?? 'P1'
  if (!isPlaylistSet(set)) throw new Error('Set de teste invalid.')
  const code = env.PLAYLIST_CODE || undefined
  if (code && !/^T(?!000$)\d{3,}$/u.test(code)) throw new Error('Cod de test invalid.')
  const lane = env.PLAYLIST_LANE ? playlistLane(env.PLAYLIST_LANE) : undefined
  const partition = env.PLAYLIST_LANE_PARTITION === '1'
  if (partition && !lane) throw new Error('Partiția nu are o bandă de test.')
  return { runId, profileRoot, stage, report: path.join(stage, 'report'), set, lane, partition, ...(code ? { code } : {}) }
}

export async function ensureRunStage(env = process.env) {
  const run = runEnvironment(env)
  await assertPlainPath(run.stage)
  await fs.mkdir(run.stage, { recursive: true })
  return run
}

export async function writeRunReport(run, input) {
  await assertPlainPath(run.report)
  await fs.mkdir(run.report, { recursive: true })
  let playwrightReportAvailable = false
  try { playwrightReportAvailable = (await fs.stat(path.join(run.report, 'playwright', 'index.html'))).isFile() } catch { /* Preflight can stop before Playwright. */ }
  const laneRows = selectedLaneRows(input.rows, run)
  const rows = run.code ? laneRows.filter(row => row.id === run.code) : laneRows
  if (run.code && rows.length !== 1) throw new Error('Codul de test nu aparține selecției cerute.')
  const quarantine = readRunQuarantine(input.startedAt)
  const report = buildRunReport({ ...input, rows, runId: run.runId, set: run.set, playwrightReportAvailable,
    quarantine: quarantine.entries, evidenceWarnings: [...(input.evidenceWarnings ?? []), ...quarantine.warnings] })
  if (run.code) report.selectionCode = run.code
  // Temporary replacement files stay in the dedicated profile, never in the
  // final report directory. A cancelled writer cannot truncate the old stage.
  for (const [name, text] of [['raport.html', renderRomanianReport(report)], ['rezultat.json', JSON.stringify(report, null, 2) + '\n']]) {
    const target = await assertPlainPath(path.join(run.report, name))
    const temporary = await assertPlainPath(path.join(run.report, `.${name}.${randomUUID()}.tmp`))
    const handle = await fs.open(temporary, 'wx')
    try { await handle.writeFile(text); await handle.sync() } finally { await handle.close() }
    await fs.rename(temporary, target)
  }
  return report
}

export async function copyReportEvidence(run, id, attachments) {
  const evidence = [], warnings = []
  if (!/^T\d{3,}$/u.test(id)) return { evidence, warnings: ['Proba nu are un cod de playlist valid.'] }
  const target = path.join(run.report, 'dovezi', id)
  await assertPlainPath(target)
  await fs.mkdir(target, { recursive: true })
  let index = 0
  for (const attachment of attachments) {
    if (!attachment.path) continue
    try {
      const source = await assertPlainPath(attachment.path)
      if (!source.toLowerCase().startsWith(path.resolve(run.stage).toLowerCase() + path.sep)) throw new Error('Dovadă din afara stagingului.')
      const info = await fs.stat(source)
      if (!info.isFile() || info.size > 512 * 1024 * 1024) throw new Error('Dovadă indisponibilă sau prea mare.')
      const extension = path.extname(source).toLowerCase()
      if (!['.png', '.jpg', '.jpeg', '.webm', '.zip', '.json', '.jsonl', '.log', '.txt'].includes(extension)) continue
      const basename = `${++index}-${path.basename(source).replace(/[^a-z0-9._-]/giu, '_')}`
      const destination = path.join(target, basename)
      await assertPlainPath(destination)
      if (['.json', '.jsonl', '.log', '.txt'].includes(extension)) {
        const text = await fs.readFile(source, 'utf8')
        if (extension === '.json') {
          let value; try { value = JSON.parse(text) } catch { value = text }
          await fs.writeFile(destination, JSON.stringify(redactEvidence(value), null, 2) + '\n')
        } else {
          const sanitized = text.split(/\r?\n/u).map(line => {
            try { return JSON.stringify(redactEvidence(JSON.parse(line))) } catch { return redactEvidence(line) }
          }).join('\n')
          await fs.writeFile(destination, sanitized)
        }
      } else await fs.copyFile(source, destination)
      evidence.push({ name: redactEvidence(attachment.name || basename), path: `dovezi/${id}/${basename}` })
    } catch { warnings.push(`Dovada ${redactEvidence(attachment.name || 'cerută')} nu a putut fi inclusă în raport.`) }
  }
  return { evidence, warnings }
}

export async function collectApplicationJournal({ profileRoot, runId, testId, startedAt, finishedAt }) {
  const fixed = path.resolve(resolveRunTestProfile()).toLowerCase()
  const candidate = path.resolve(profileRoot).toLowerCase()
  if (candidate !== fixed && !candidate.startsWith(fixed + path.sep)) throw new Error('Jurnalul poate proveni numai din profilul separat de test.')
  const rows = [], warnings = []
  const live = path.join(profileRoot, 'live')
  try {
    await assertPlainPath(live)
    const journals = (await fs.readdir(live)).filter(name => /^playlist-actions(?:-[a-z0-9-]+)?\.jsonl$/iu.test(name))
    if (!journals.length) warnings.push('Jurnalul JSON al aplicației nu este disponibil pentru această probă.')
    for (const name of journals) {
    const journal = path.join(live, name)
    await assertPlainPath(journal)
    const text = await fs.readFile(journal, 'utf8')
    for (const line of text.split(/\r?\n/u)) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line), time = Date.parse(row.time)
        if (row.runId === runId && row.testId === testId && time >= startedAt && time <= finishedAt) rows.push(redactEvidence(row))
      } catch { warnings.push('O înregistrare din jurnalul de test nu a putut fi citită.') }
    }
    }
  } catch { warnings.push('Jurnalul JSON al aplicației nu este disponibil pentru această probă.') }
  // Only the explicitly isolated application's log is read. No sibling profile,
  // provider credential directory or external agent session is traversed/copied.
  const log = path.join(live, 'logs', 'main.log')
  const appLog = []
  try {
    await assertPlainPath(log)
    const info = await fs.stat(log)
    const handle = await fs.open(log, 'r')
    try {
      const size = Math.min(info.size, 2 * 1024 * 1024), buffer = Buffer.alloc(size)
      await handle.read(buffer, 0, size, info.size - size)
      for (const line of buffer.toString('utf8').split(/\r?\n/u)) {
        const timestamp = line.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/u)?.[0]
        const at = timestamp ? Date.parse(timestamp) : NaN
        if (at >= startedAt - 1000 && at <= finishedAt + 1000) appLog.push(redactEvidence(line))
      }
    } finally { await handle.close() }
  } catch { warnings.push('Fragmentul jurnalului aplicației nu este disponibil pentru minutul probei.') }
  return { schema: 'CODEVALANCHE_PLAYLIST_EVIDENCE_V1', runId, testId, startedAt: new Date(startedAt).toISOString(), finishedAt: new Date(finishedAt).toISOString(), actions: rows, applicationLog: appLog, warnings }
}


const NATIVE_FAILURE_LIMITS = Object.freeze({ bytes: 2 * 1024 * 1024, events: 512, lineBytes: 128 * 1024, milliseconds: 2000 })
const NATIVE_FAILURE_KINDS = new Set([
  'run.started', 'run.checkpointed', 'run.cancel.requested', 'run.recovery.decision', 'run.finished', 'run.failed', 'run.cancelled',
  'plan.proposed', 'tool.requested', 'tool.started', 'tool.provider_entered', 'tool.stdout', 'tool.stderr', 'tool.exited', 'tool.resolved', 'tool.failed',
  'user_question.requested', 'user_question.answered', 'user_question.resume_started', 'user_question.cancelled', 'user_question.timed_out',
  'approval.requested', 'approval.granted', 'approval.rejected', 'approval.batched', 'evidence.added', 'budget.updated', 'claim.waived',
  'lease.takeover', 'authority.denied', 'external_diff.decision_requested', 'external_diff.decided',
])
const NATIVE_FAILURE_STATUSES = new Set(['idle', 'running', 'cancel_requested', 'cancelled', 'failed', 'finished', 'interrupted', 'waiting_approval', 'waiting_user_question'])
const NATIVE_FAILURE_CODES = new Set([
  'completed', 'external_agent_conversation_completed', 'safe_boundary_reached', 'user', 'native', 'stopped',
  'process_failed', 'request_failed', 'cancelled', 'timeout', 'disconnected', 'actor_completion_lost',
  'external_agent_interrupted_by_runtime_restart', 'external_agent_process_tree_cleanup_unconfirmed',
  'claude_cli_external_agent_failed', 'claude_cli_turn_cancelled_or_timed_out', 'claude_projection_refused',
  'native_connection_unavailable', 'native_credentials_stale', 'native_account_credentials_stale',
  'native_dynamic_tool_unavailable', 'run_cancelled_before_tool_start', 'run_failed_before_tool_start',
  'permission_not_granted', 'authority.denied', 'ask_user_question_cancelled', 'native_approval_expired',
  'preview_tool_unavailable', 'preview_tool_failed', 'embedded_browser_tool_unavailable', 'browser_tool_failed',
])
const NATIVE_FAILURE_CAPABILITIES = new Set(['external_agent.run', 'native.tool.call', 'terminal.exec', 'mcp.call', 'fs.read_file', 'fs.write_file', 'fs.edit_file', 'ask_user_question'])
const NATIVE_FAILURE_TOOLS = new Set([
  'browser_list_tabs', 'browser_open', 'browser_navigate', 'browser_history', 'browser_snapshot', 'browser_click', 'browser_type',
  'browser_scroll', 'browser_press', 'browser_screenshot', 'preview_start', 'preview_status', 'preview_stop',
  'vercel_publish', 'read_tool_guide', 'shell', 'exec_command', 'write_stdin', 'apply_patch',
])
const NATIVE_RUN_ID = /^run_(?:(?:[1-9]\d*_)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|automation_[a-f0-9]{64})$/iu
const enumValue = (value, allowed) => typeof value === 'string' ? allowed.has(value) ? value : 'other' : undefined
const samePath = (left, right) => process.platform === 'win32' ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase() : path.resolve(left) === path.resolve(right)

async function openPlainWitnessFile(file) {
  await assertPlainPath(file)
  const before = await fs.lstat(file)
  if (!before.isFile() || before.nlink !== 1 || !samePath(await fs.realpath(file), file)) throw new Error('native_witness_path_refused')
  const handle = await fs.open(file, 'r')
  try {
    const opened = await handle.stat()
    await assertPlainPath(file)
    const current = await fs.lstat(file)
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== before.ino || opened.dev !== before.dev
        || current.ino !== opened.ino || current.dev !== opened.dev) throw new Error('native_witness_path_changed')
    return { handle, size: opened.size }
  } catch (error) { await handle.close(); throw error }
}

function nativeFailureEvent(event, startedAt, finishedAt) {
  if (!event || !NATIVE_RUN_ID.test(event.runId ?? '') || !Number.isSafeInteger(event.seq) || event.seq < 1) return null
  const time = typeof event.ts === 'string' ? Date.parse(event.ts) : NaN
  if (!Number.isFinite(time) || time < startedAt || time > finishedAt) return null
  const row = { runId: event.runId, seq: event.seq, kind: enumValue(event.kind, NATIVE_FAILURE_KINDS) ?? 'other' }
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : {}
  const projected = {
    status: enumValue(payload.status, NATIVE_FAILURE_STATUSES),
    reason: enumValue(payload.reason, NATIVE_FAILURE_CODES),
    errorCode: enumValue(payload.error?.code, NATIVE_FAILURE_CODES),
    capabilityId: enumValue(payload.capabilityId, NATIVE_FAILURE_CAPABILITIES),
    toolName: enumValue(payload.toolName ?? payload.input?.tool, NATIVE_FAILURE_TOOLS),
  }
  // Only these native evidence envelopes have a bounded diagnostic projection.
  // Their arguments, text, output and all remaining content are discarded.
  if (event.kind === 'evidence.added' && typeof payload.content === 'string' && Buffer.byteLength(payload.content) <= 64 * 1024) {
    let content
    try { content = JSON.parse(payload.content) } catch { /* A non-JSON artifact has no diagnostic fields. */ }
    if (payload.kind === 'native_tool_request' && content?.method === 'item/tool/call') {
      projected.capabilityId = 'native.tool.call'
      projected.toolName = enumValue(content.params?.tool, NATIVE_FAILURE_TOOLS)
    }
    if (['codevalanche.codex_actor_failure.v1', 'codevalanche.actor_completion_failure.v1'].includes(content?.format)) {
      projected.errorCode = enumValue(content.code ?? content.actorFailureCode, NATIVE_FAILURE_CODES)
    }
  }
  for (const [key, value] of Object.entries(projected)) if (value !== undefined) row[key] = value
  return row
}

/** Read-only journal-tail evidence, collected without audit verification. */
export async function collectNativeRunFailureWitness(input, env = process.env) {
  try {
    const run = runEnvironment(env)
    if (!samePath(input.profileRoot, run.profileRoot) || input.runId !== run.runId || !/^T\d{3,}$/u.test(input.testId)
        || !Number.isSafeInteger(input.pid) || input.pid < 1 || !Number.isFinite(input.startedAt) || !Number.isFinite(input.finishedAt)
        || input.finishedAt < input.startedAt || input.finishedAt - input.startedAt > 24 * 60 * 60_000) throw new Error('scope')
    await assertPlainPath(run.profileRoot)
    if (!samePath(await fs.realpath(run.profileRoot), run.profileRoot)) throw new Error('profile')
    const ownerFile = await openPlainWitnessFile(path.join(run.profileRoot, 'control', 'session.json'))
    let owner
    try {
      if (ownerFile.size > 8192) throw new Error('owner_size')
      const bytes = Buffer.alloc(ownerFile.size)
      const read = await ownerFile.handle.read(bytes, 0, bytes.length, 0)
      if (read.bytesRead !== bytes.length) throw new Error('owner_changed')
      owner = JSON.parse(bytes.toString('utf8'))
    } finally { await ownerFile.handle.close() }
    if (owner.schema !== 'CODEVALANCHE_PLAYLIST_TEST_MODE_V1' || owner.profile !== path.basename(run.profileRoot)
        || owner.runId !== run.runId || owner.pid !== input.pid) throw new Error('owner')
    const result = { schema: 'CODEVALANCHE_PLAYLIST_NATIVE_FAILURE_V1', runId: run.runId, testId: input.testId,
      observation: 'unverified_journal_tail', partial: false, truncated: false, events: [], warnings: [] }
    let remaining = NATIVE_FAILURE_LIMITS.bytes
    let found = false
    const deadline = performance.now() + NATIVE_FAILURE_LIMITS.milliseconds
    for (const directory of ['agent-events-v2', 'agent-events']) {
      let source
      try { source = await openPlainWitnessFile(path.join(run.profileRoot, 'live', directory, 'events.jsonl')) }
      catch (error) { if (error.code === 'ENOENT') continue; throw error }
      found = true
      try {
        if (remaining === 0 || performance.now() >= deadline) { result.partial = result.truncated = true; break }
        const length = Math.min(source.size, remaining)
        remaining -= length
        const offset = source.size - length
        const bytes = Buffer.alloc(length)
        const read = await source.handle.read(bytes, 0, length, offset)
        if (read.bytesRead !== length || (await source.handle.stat()).size !== source.size) result.partial = true
        let text = bytes.subarray(0, read.bytesRead).toString('utf8')
        if (offset > 0) {
          result.partial = result.truncated = true
          const boundary = text.indexOf('\n')
          text = boundary < 0 ? '' : text.slice(boundary + 1)
        }
        if (text && !text.endsWith('\n')) {
          result.partial = result.truncated = true
          const boundary = text.lastIndexOf('\n')
          text = boundary < 0 ? '' : text.slice(0, boundary + 1)
        }
        for (const line of text.split('\n')) {
          if (!line.trim()) continue
          if (performance.now() >= deadline) { result.partial = result.truncated = true; break }
          if (Buffer.byteLength(line) > NATIVE_FAILURE_LIMITS.lineBytes) { result.partial = result.truncated = true; continue }
          let event
          try { event = JSON.parse(line) } catch { result.partial = true; continue }
          const row = nativeFailureEvent(event, input.startedAt, input.finishedAt)
          if (!row) continue
          result.events.push(row)
          if (result.events.length > NATIVE_FAILURE_LIMITS.events) {
            result.events.shift()
            result.partial = result.truncated = true
          }
        }
      } finally { await source.handle.close() }
    }
    if (!found) { result.partial = true; result.warnings.push('Jurnalul nativ nu este disponibil pentru această probă.') }
    return result
  } catch { throw new Error('Fragmentul nativ a fost refuzat deoarece profilul, rularea, procesul sau calea nu au putut fi confirmate.') }
}
