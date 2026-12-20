/** Development-only, client-side proof. Never launches the application or implements IPC. */
import { readFile, lstat, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { summarizeReceipts } from '../astra126/measurement.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const testRoot = path.join(root, 'test-results/fn7')
class Refusal extends Error {}
function requireThat(condition, code) { if (!condition) throw new Refusal(code) }
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const meaningful = value => object(value) && Object.keys(value).length > 0
function subset(actual, expected) {
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((value, i) => subset(actual[i], value))
  if (object(expected)) return object(actual) && Object.entries(expected).every(([key, value]) => Object.hasOwn(actual, key) && subset(actual[key], value))
  return Object.is(actual, expected)
}
function within(base, candidate) {
  const relative = path.relative(base, candidate)
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative)
}
async function ownedPath(value, base, code, { exists = true } = {}) {
  requireThat(typeof value === 'string' && value.length > 0, code)
  const resolved = path.resolve(base, value)
  requireThat(within(base, resolved), code)
  // Reject junctions/symlinks in every existing component, including the worktree anchor.
  let current = resolved
  while (true) {
    try {
      const info = await lstat(current)
      requireThat(!info.isSymbolicLink() && (!info.isFile() || info.nlink === 1), code)
    }
    catch (error) { if (error instanceof Refusal || error.code !== 'ENOENT') throw error }
    if (current === path.dirname(current)) break
    current = path.dirname(current)
  }
  if (exists) {
    const canonical = await realpath(resolved)
    requireThat(within(await realpath(base), canonical), code)
  }
  return resolved
}
function requestPath(value) {
  requireThat(typeof value === 'string' && value.startsWith('/api/') && !/[\\#\r\n]/u.test(value), 'invalid_request_path')
  const parsed = new URL(value, 'http://127.0.0.1')
  requireThat(parsed.pathname === value.split('?')[0] && parsed.origin === 'http://127.0.0.1' && !/%(?:2e|2f|5c)/iu.test(parsed.pathname), 'invalid_request_path')
  for (const key of parsed.searchParams.keys()) requireThat(!/(password|token|secret|credential|authorization|cookie|capability|api[_-]?key)/iu.test(key), 'credential_query_refused')
  return parsed.pathname
}
function matches(form, value) {
  const expression = form.split('/').map(part => part === '[...segments]' ? '.+' : /^\[[^\]]+\]$/u.test(part) ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('/')
  return new RegExp(`^${expression}$`, 'u').test(value)
}
function noCredentials(value) {
  if (!value || typeof value !== 'object') return
  for (const [key, child] of Object.entries(value)) {
    requireThat(!/(password|token|secret|credential)/iu.test(key), 'credential_body_refused')
    noCredentials(child)
  }
}
function expected(value) {
  requireThat(object(value) && Number.isInteger(value.status) && value.status >= 200 && value.status < 300, 'positive_status_required')
  requireThat(meaningful(value.jsonSubset) || (value.bodyEmpty === true && meaningful(value.headers)), 'positive_assertion_required')
}
function headersFrom(input = {}) {
  requireThat(object(input), 'invalid_headers')
  const result = {}
  for (const [name, value] of Object.entries(input)) {
    requireThat(!/^(host|connection|content-length|transfer-encoding)$/iu.test(name), 'reserved_header_refused')
    if (object(value)) {
      requireThat(Object.keys(value).length === 1 && /^[A-Z][A-Z0-9_]*$/u.test(value.env), 'invalid_header_env_reference')
      requireThat(typeof process.env[value.env] === 'string' && process.env[value.env].length > 0, 'header_env_missing')
      result[name] = process.env[value.env]
    } else {
      requireThat(!/(authorization|cookie|token|secret|capability|key)/iu.test(name), 'secret_header_requires_env')
      requireThat(typeof value === 'string', 'invalid_header')
      result[name] = value
    }
    requireThat(!/[\r\n]/u.test(result[name]), 'invalid_header')
  }
  return result
}
async function receipts(file, offset = 0) {
  const bytes = await readFile(file)
  requireThat(bytes.length >= offset, 'observer_receipt_truncated')
  const text = bytes.subarray(offset).toString('utf8')
  return text.split('\n').filter(Boolean).map(line => {
    let row
    try { row = JSON.parse(line) } catch { throw new Refusal('invalid_observer_receipt') }
    requireThat(object(row) && typeof row.requestId === 'string' && ['start', 'finish'].includes(row.event) && typeof row.method === 'string'
      && typeof row.path === 'string' && row.path.startsWith('/api/') && Number.isFinite(row.startedAt) && typeof row.completed === 'boolean'
      && (row.event !== 'finish' || (Number.isInteger(row.status) && Number.isFinite(row.durationMs))), 'invalid_observer_receipt')
    return row
  })
}
async function loadPlan(file) {
  let plan
  try { plan = JSON.parse(await readFile(file, 'utf8')) } catch { throw new Refusal('invalid_plan_json') }
  requireThat(plan.schema === 'fn7.ownership-plan@1', 'invalid_plan_schema')
  const profile = await ownedPath(plan.profile, testRoot, 'profile_outside_test_root')
  const markerPath = await ownedPath('.fn7-profile.json', profile, 'profile_marker_outside_profile')
  const marker = JSON.parse(await readFile(markerPath, 'utf8'))
  requireThat(marker.schema === 'fn7.isolated-profile@1' && ['test', 'manual-login'].includes(marker.purpose)
    && marker.rehearsalIdentifier === 'com.codevalanche.fn7.rehearsal', 'isolated_profile_marker_required')
  const receiptFile = await ownedPath(plan.receipts, testRoot, 'receipts_outside_test_root')
  await receipts(receiptFile)
  let origin
  try { origin = new URL(plan.origin) } catch { throw new Refusal('loopback_origin_required') }
  requireThat(origin.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(origin.hostname) && origin.port
    && !origin.username && !origin.password && origin.pathname === '/' && !origin.search && !origin.hash, 'loopback_origin_required')
  requireThat(Array.isArray(plan.fixtures) && plan.fixtures.length > 0, 'prepared_fixtures_required')
  for (const fixture of plan.fixtures) {
    const location = await ownedPath(fixture.path, profile, 'fixture_path_outside_profile')
    requireThat(/^[a-f0-9]{64}$/u.test(fixture.sha256), 'invalid_fixture_hash')
    requireThat(createHash('sha256').update(await readFile(location)).digest('hex') === fixture.sha256, 'fixture_hash_mismatch')
  }
  const baseline = JSON.parse(await readFile(path.join(root, 'audit/FN-7/routes-baseline.json'), 'utf8'))
  const native = baseline.filter(row => row.classification === 'desktop-domain')
  requireThat(native.length === 23, 'native_route_inventory_changed_review_required')
  const forms = new Map(native.flatMap(row => row.methods.map(method => [`${method} ${row.route}`, row.route])))
  requireThat(Array.isArray(plan.cases) && plan.cases.length > 0, 'cases_empty')
  const commonHeaders = headersFrom(plan.headers)
  const covered = new Set()
  for (const entry of plan.cases) {
    const key = `${entry.method} ${entry.route}`
    requireThat(forms.has(key), 'unknown_native_method_form')
    requireThat(matches(entry.route, requestPath(entry.path)), 'case_path_mismatch')
    expected(entry.expected); noCredentials(entry.body)
    entry.resolvedHeaders = { ...commonHeaders, ...headersFrom(entry.headers) }
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(entry.method)) requireThat(Array.isArray(entry.sideEffects) && entry.sideEffects.length > 0, 'mutation_side_effect_required')
    for (const check of entry.sideEffects ?? []) {
      requireThat(['json-file', 'readback'].includes(check.type), 'unknown_side_effect_check')
      if (check.type === 'json-file') {
        check.resolvedPath = await ownedPath(check.path, profile, 'side_effect_path_outside_profile', { exists: false })
        requireThat(check.exists === false || meaningful(check.jsonSubset), 'side_effect_assertion_required')
      } else {
        const pathname = requestPath(check.path)
        requireThat(native.some(route => route.methods.includes('GET') && matches(route.route, pathname)), 'readback_native_get_required')
        expected(check.expected)
      }
    }
    covered.add(key)
  }
  requireThat([...forms.keys()].every(key => covered.has(key)), 'missing_method_form')
  const canary = plan.observerCanary
  requireThat(object(canary) && canary.method === 'GET' && Number.isInteger(canary.expectedStatus) && canary.expectedStatus >= 100 && canary.expectedStatus <= 599, 'observer_canary_required')
  canary.observedPath = requestPath(canary.path)
  requireThat(!baseline.some(route => matches(route.route, canary.observedPath)), 'observer_canary_must_be_outside_fn7')
  return { plan, native, forms, profile, receiptFile, origin: origin.origin, commonHeaders }
}
async function httpRequest(context, entry, expectation, options) {
  let response
  try {
    response = await fetch(context.origin + entry.path, {
      method: entry.method ?? 'GET', headers: { ...context.commonHeaders, ...entry.resolvedHeaders,
        ...(entry.body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(entry.body === undefined ? {} : { body: JSON.stringify(entry.body) }), redirect: 'manual', signal: AbortSignal.timeout(options.requestTimeout),
    })
  } catch { throw new Refusal('http_request_failed') }
  requireThat(response.status < 300 || response.status >= 400, 'redirect_refused')
  requireThat(response.status === expectation.status, 'unexpected_status')
  const text = await response.text()
  requireThat(Buffer.byteLength(text) <= 8 * 1024 * 1024, 'response_too_large')
  if (expectation.jsonSubset !== undefined) {
    let actual
    try { actual = JSON.parse(text) } catch { throw new Refusal('response_json_required') }
    requireThat(subset(actual, expectation.jsonSubset), 'response_subset_mismatch')
  }
  if (expectation.bodyEmpty === true) requireThat(text.length === 0, 'response_body_must_be_empty')
  for (const [key, value] of Object.entries(expectation.headers ?? {})) requireThat(response.headers.get(key) === value, 'response_header_mismatch')
  return response.status
}
async function canary(context, options) {
  const offset = (await readFile(context.receiptFile)).length
  const entry = context.plan.observerCanary
  await httpRequest(context, entry, { status: entry.expectedStatus }, options)
  const deadline = Date.now() + options.observerTimeout
  do {
    const rows = await receipts(context.receiptFile, offset)
    const finish = rows.find(row => row.event === 'finish' && row.path === entry.observedPath && row.method === 'GET' && row.completed && row.status === entry.expectedStatus)
    if (finish && rows.some(row => row.event === 'start' && row.requestId === finish.requestId && row.path === entry.observedPath)) return
    await new Promise(resolve => setTimeout(resolve, 20))
  } while (Date.now() < deadline)
  throw new Refusal('observer_canary_missing')
}
async function main() {
  const args = process.argv.slice(2), options = { requestTimeout: 10000, observerTimeout: 1500 }
  let planFile, prepareOnly = false
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--prepare-only') prepareOnly = true
    else if (arg === '--plan') planFile = args[++index]
    else if (['--observer-timeout-ms', '--request-timeout-ms'].includes(arg)) {
      const value = Number(args[++index])
      requireThat(Number.isInteger(value) && value >= 20 && value <= 60000, 'invalid_timeout')
      options[arg === '--observer-timeout-ms' ? 'observerTimeout' : 'requestTimeout'] = value
    } else if (arg === '--help') {
      console.log('Usage: node scripts/fn7/measure-ownership.mjs --plan <external-plan.json> [--prepare-only] [--observer-timeout-ms 1500] [--request-timeout-ms 10000]')
      return
    } else throw new Refusal('unknown_argument')
  }
  requireThat(typeof planFile === 'string', 'plan_required')
  const context = await loadPlan(planFile)
  const base = { schema: 'fn7.ownership-report@1', requiredRouteForms: context.native.length, requiredMethodForms: context.forms.size,
    sent: 0, migratedRequestsAtNode: null, observerVerified: false, sideEffectChecks: 0,
    limitations: ['Focused client HTTP ownership only; no resource/idle/chat benchmark.', 'Auth/login/logout and full signed-feed two-application upgrade are separate proofs.'] }
  if (prepareOnly) { console.log(JSON.stringify({ ...base, status: 'READY_AFTER_131_NOT_RUN' })); return }
  await canary(context, options)
  const offset = (await readFile(context.receiptFile)).length
  const startedAt = Date.now(), statuses = []
  let checks = 0
  for (const entry of context.plan.cases) {
    statuses.push({ route: entry.route, method: entry.method, status: await httpRequest(context, entry, entry.expected, options) })
    for (const check of entry.sideEffects ?? []) {
      if (check.type === 'readback') await httpRequest(context, { ...check, resolvedHeaders: entry.resolvedHeaders }, check.expected, options)
      else {
        const location = await ownedPath(check.path, context.profile, 'side_effect_path_outside_profile', { exists: check.exists !== false })
        if (check.exists === false) {
          try { await lstat(location); throw new Refusal('side_effect_file_still_exists') }
          catch (error) { if (error instanceof Refusal || error.code !== 'ENOENT') throw error }
        } else {
          let actual
          try { actual = JSON.parse(await readFile(location, 'utf8')) } catch { throw new Refusal('side_effect_json_required') }
          requireThat(subset(actual, check.jsonSubset), 'side_effect_subset_mismatch')
        }
      }
      checks++
    }
  }
  await canary(context, options)
  const entries = (await receipts(context.receiptFile, offset)).filter(row => context.native.some(route => matches(route.route, row.path)))
  const summary = summarizeReceipts(entries, { startedAt, endedAt: Date.now() + 1 })
  requireThat(summary.totalNodeRequests === 0, 'owned_requests_reached_node')
  console.log(JSON.stringify({ ...base, status: 'PASS_FOCUSED_OWNERSHIP_ONLY', sent: statuses.length, responses: statuses,
    migratedRequestsAtNode: summary.totalNodeRequests, observerVerified: true, sideEffectChecks: checks }))
}
try { await main() } catch (error) {
  // Never echo raw exception text, response bodies, plan bodies, credentials or headers.
  console.error(JSON.stringify({ status: 'FAIL_NO_OWNERSHIP_CLAIM', error: error instanceof Refusal ? error.message : 'input_or_io_failed' }))
  process.exitCode = 1
}
