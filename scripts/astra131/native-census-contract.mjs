/** Census rules for the Astra131 native routes: what a Node reception is,
 * which relay reason explains it, and when a lane proves native ownership.
 * The runner gathers evidence; every verdict is computed here. */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import path from 'node:path'

export const CENSUS_SCHEMA = 'astra131.native-census@1'
export const PROBE_HEADER = 'x-astra131-census-probe'
export const ACCEPTANCE_WINDOW_MS = 600000
/** A rate-limited relay line covers every relay of its reason for one minute. */
export const RELAY_LOG_INTERVAL_MS = 60000
const CLOCK_SLACK_MS = 2000

/** The 9 migrated GET routes; phase 2 needs W8/W9 before Node stops receiving them. */
export const MIGRATED_ROUTES = Object.freeze([
  { path: '/api/health', phase: 1, session: false },
  { path: '/api/codevalanche-desktop/visual-frame', phase: 1, session: true },
  { path: '/api/codevalanche-desktop/third-party-notices', phase: 1, session: true },
  { path: '/api/codevalanche-desktop/feature-flags', phase: 1, session: true },
  { path: '/api/codevalanche/studio-ui-state', phase: 1, session: true },
  { path: '/api/ai-usage', phase: 2, session: true },
  { path: '/api/codevalanche/profile', phase: 2, session: true },
  { path: '/api/codevalanche-desktop/release-history', phase: 2, session: true },
  { path: '/api/codevalanche/models', phase: 2, session: true },
])
/** The legacy API aliases the retired Next proxy accepted, in its order. */
const LEGACY_ALIASES = [['/api/creator-desktop', '/api/codevalanche-desktop'], ['/api/creator', '/api/codevalanche']]
export const ALIAS_PATHS = Object.freeze(MIGRATED_ROUTES.flatMap(route => LEGACY_ALIASES
  .filter(([, current]) => route.path.startsWith(current + '/')).map(([legacy, current]) => legacy + route.path.slice(current.length))))

/** The canonical migrated route an exact path or alias spelling names, else null. */
export function migratedRoute(pathname) {
  if (MIGRATED_ROUTES.some(route => route.path === pathname)) return pathname
  for (const [legacy, current] of LEGACY_ALIASES) {
    if (!pathname.startsWith(legacy + '/')) continue
    const canonical = current + pathname.slice(legacy.length)
    return MIGRATED_ROUTES.some(route => route.path === canonical) ? canonical : null
  }
  return null
}

/** Where cargo put the evidence host: `CARGO_TARGET_DIR` wins over the
 * workspace's own target directory, so a stale binary is never measured. */
export function browserHostBinary(env = process.env, platform = process.platform, root = process.cwd()) {
  const target = env.CARGO_TARGET_DIR ? path.resolve(root, env.CARGO_TARGET_DIR) : path.resolve(root, 'tests/rust/astra131-ingress/target')
  return path.join(target, 'debug', 'astra131-browser-host' + (platform === 'win32' ? '.exe' : ''))
}

/** `eager,demand` by default; `-off` keeps the ingress gate but not the native routes. */
export function parseLanes(text = 'eager,demand') {
  const lanes = String(text).split(',').map(value => value.trim()).filter(Boolean).map(name => {
    const match = /^(eager|demand)(-off)?$/u.exec(name)
    if (!match) throw Error(`Unknown census lane: ${name}`)
    return { name, mode: match[1], nativeRoutes: !match[2] }
  })
  if (!lanes.length || new Set(lanes.map(lane => lane.name)).size !== lanes.length) throw Error('Census lanes must be distinct and non-empty')
  return lanes
}

/** Host flags for one lane. Both flags are exact `"1"` values or the lane is flag-off. */
export function laneEnvironment(lane, base) {
  const env = { ...base, CODEVALANCHE_DESKTOP_RUST_HTTP_INGRESS: '1', CODEVALANCHE_DESKTOP_RUST_NATIVE_ROUTES: lane.nativeRoutes ? '1' : '0' }
  return env
}

/** Receipt fields the Node preload adds. Values are reduced to booleans and a
 * numeric probe serial; no cookie, origin or other header value is kept. */
export function censusRequestFacts(headers) {
  const cookie = [headers.cookie ?? []].flat().join('; ')
  const probe = headers[PROBE_HEADER]
  return {
    viaProxy: typeof headers.origin === 'string' && headers.origin.length > 0,
    sessionCookie: /(?:^|;\s*)codevalanche_session=[^;\s]/u.test(cookie),
    probe: typeof probe === 'string' && /^\d{1,9}$/u.test(probe) ? Number(probe) : null,
  }
}

/** One row per request; a later `finish` replaces its `start`. */
export function latestReceipts(entries) {
  const latest = new Map()
  for (const [index, row] of entries.entries()) latest.set(row.requestId ?? `legacy:${index}`, row)
  return [...latest.values()]
}

/** Shell `main.log` lines: `<utc> +<ms>ms [<level>] [codevalanche-desktop] <message> <json>`. */
export function parseShellLog(text) {
  const relays = [], leaseExpiries = []
  for (const line of String(text).split('\n')) {
    const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) \+[\d.]+ms \[(\w+)\] \[codevalanche-desktop\] (\S+)(?: (\{.*\}))?$/u.exec(line.trim())
    if (!match) continue
    let details = {}
    try { details = match[4] ? JSON.parse(match[4]) : {} } catch { continue }
    const at = Date.parse(match[1])
    if (match[3] === 'native_route_relayed' && typeof details.reason === 'string') {
      relays.push({ at, route: typeof details.route === 'string' ? details.route : null, reason: details.reason })
    } else if (match[3] === 'live_state_lease_expired' || details.code === 'live_state_lease_expired') {
      leaseExpiries.push({ at, key: typeof details.key === 'string' ? details.key : null })
    }
  }
  return { relays, leaseExpiries }
}

/** Node's pino lines (JSON); the publisher logs each unacknowledged fence. */
export function parseNodeLog(text) {
  const fenceFailures = []
  for (const line of String(text).split('\n')) {
    const start = line.indexOf('{')
    if (start < 0) continue
    let row
    try { row = JSON.parse(line.slice(start)) } catch { continue }
    if (row?.code === 'live_state_fence_unacknowledged') fenceFailures.push({ at: typeof row.time === 'string' ? Date.parse(row.time) : null, key: typeof row.key === 'string' ? row.key : null })
  }
  return { fenceFailures }
}

/** Numbers the host may publish in its state file; anything else is dropped. */
export function projectHostNativeCounters(raw) {
  const counts = value => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter(([key, count]) => /^[a-z_]{1,64}$/u.test(key) && Number.isSafeInteger(count) && count >= 0))
    : null
  const native = raw?.nativeRoutes
  const leaseExpiries = raw?.liveState?.leaseExpiries
  return {
    relays: counts(native?.relays), answers: counts(native?.answers),
    leaseExpiries: Number.isSafeInteger(leaseExpiries) && leaseExpiries >= 0 ? leaseExpiries : null,
  }
}

/** The relay line that explains a Node reception of a migrated path, if any. */
export function relayFor(reception, relays) {
  const covering = relays.filter(line => line.at <= reception.startedAt + CLOCK_SLACK_MS && line.at > reception.startedAt - RELAY_LOG_INTERVAL_MS - CLOCK_SLACK_MS)
  const exact = covering.filter(line => line.route === reception.route).at(-1)
  if (exact) return { reason: exact.reason, attribution: 'route' }
  const shared = covering.at(-1)
  return shared ? { reason: shared.reason, attribution: 'rate-limited-reason' } : null
}

/** The only refusal-shaped answer a native route gives: notices that are not installed. */
export const NOTICES_UNAVAILABLE_BODY = '{"ok":false,"error":"third_party_notices_unavailable"}'
const NOTICES = '/api/codevalanche-desktop/third-party-notices'
const answered = status => Number.isInteger(status) && status < 400

/** Count a proxied reception's relay reason on its row, or record it as unmapped. */
function mapRelay(row, unmapped, receipt, route, relays, mode) {
  const relay = relayFor({ route, startedAt: receipt.startedAt }, relays)
  if (!relay) { row.unmapped++; unmapped.push({ method: receipt.method, path: receipt.path, startedAt: receipt.startedAt }); return }
  row.relayReasons[relay.reason] = (row.relayReasons[relay.reason] ?? 0) + 1
  // D1: with Node dormant there is no live generation, so health relays and wakes Node.
  if (mode === 'demand' && route === '/api/health' && relay.reason === 'live_state_unsettled') row.acceptedByDecision++
}

const emptyRow = route => ({ path: route.path, phase: route.phase, clientRequests: 0, clientResponses: 0, clientStatuses: {},
  nodeReceptions: 0, authenticatedGets: 0, unauthenticatedProxied: 0, shellProbes: 0, answeredWithoutNode: 0, refusedWithoutNode: 0, relayReasons: {}, unmapped: 0, acceptedByDecision: 0 })

/** Per-route counts for one window. `answeredWithoutNode` is derived: client
 * answers below 400 minus proxied Node answers below 400. The browser ledger
 * has no bodies, so a shell refusal is never counted as a native answer. */
export function routeWindow({ client, receipts, relays, window, mode = 'eager', nativeRoutes = true }) {
  const inside = row => row.startedAt >= window.startedAt && row.startedAt < window.endedAt
  const rows = new Map(MIGRATED_ROUTES.map(route => [route.path, { ...emptyRow(route), clientAnswered: 0, nodeAnswered: 0 }]))
  for (const request of (client ?? []).filter(inside)) {
    const route = migratedRoute(request.path)
    if (!route || request.probe != null) continue
    const row = rows.get(route)
    row.clientRequests++
    if (Number.isInteger(request.status)) { row.clientResponses++; row.clientStatuses[request.status] = (row.clientStatuses[request.status] ?? 0) + 1 }
    if (answered(request.status)) row.clientAnswered++
  }
  const unmapped = []
  for (const receipt of latestReceipts(receipts ?? []).filter(inside)) {
    const route = migratedRoute(receipt.path)
    if (!route || receipt.probe != null) continue
    const row = rows.get(route)
    row.nodeReceptions++
    if (!receipt.viaProxy) { row.shellProbes++; continue }
    if (receipt.method === 'GET' && receipt.sessionCookie) row.authenticatedGets++
    else row.unauthenticatedProxied++
    if (answered(receipt.status)) row.nodeAnswered++
    if (nativeRoutes) mapRelay(row, unmapped, receipt, route, relays ?? [], mode)
  }
  const routes = [...rows.values()].map(({ clientAnswered, nodeAnswered, ...row }) => {
    const proxied = row.authenticatedGets + row.unauthenticatedProxied
    return { ...row, answeredWithoutNode: Math.max(0, clientAnswered - nodeAnswered), refusedWithoutNode: Math.max(0, row.clientResponses - clientAnswered - (proxied - nodeAnswered)) }
  })
  return { routes, unmapped }
}

/** Focused probe: each request carries a serial, so a request reached Node
 * exactly when its serial did. A shell answer is native only when it is a
 * route answer, never a gate refusal. */
export function probeCensus({ sent, receipts, relays, mode = 'eager', nativeRoutes = true }) {
  const atNode = new Map(latestReceipts(receipts ?? []).filter(row => row.probe != null).map(row => [row.probe, row]))
  const rows = new Map(MIGRATED_ROUTES.map(route => [route.path, { path: route.path, phase: route.phase, sent: 0, native: 0, relayed: 0, refusedByShell: 0, failed: 0,
    nativeStatuses: {}, relayReasons: {}, unmapped: 0, acceptedByDecision: 0 }]))
  const unmapped = []
  for (const request of sent ?? []) {
    const route = migratedRoute(request.path)
    if (!route) continue
    const row = rows.get(route)
    row.sent++
    if (!Number.isInteger(request.status)) { row.failed++; continue }
    const receipt = atNode.get(request.serial)
    if (receipt) {
      row.relayed++
      if (nativeRoutes) mapRelay(row, unmapped, receipt, route, relays ?? [], mode)
      continue
    }
    if (!answered(request.status) && !(route === NOTICES && request.status === 404 && request.noticesUnavailable === true)) { row.refusedByShell++; continue }
    row.native++
    row.nativeStatuses[request.status] = (row.nativeStatuses[request.status] ?? 0) + 1
  }
  return [...rows.values()]
}

/** Lane verdict. A smoke run is never acceptance; a missing native answer is
 * NOT_PROVEN, never a zero; phase-2 receptions are listed, not hidden. */
export function assessLane(lane) {
  const failures = [], pending = []
  const windows = lane.windows ?? []
  const acceptance = ['idle', 'chat'].every(name => {
    const window = windows.find(row => row.name === name)
    return window?.requestedDurationMs === ACCEPTANCE_WINDOW_MS && window.endedAt - window.startedAt >= ACCEPTANCE_WINDOW_MS
  })
  if (!windows.some(row => row.name === 'idle') || !windows.some(row => row.name === 'chat')) failures.push('idle and chat windows are both required')
  const measured = windows.filter(row => ['idle', 'chat'].includes(row.name))
  for (const route of MIGRATED_ROUTES) {
    const rows = measured.map(window => window.routes.find(row => row.path === route.path))
    const atNode = rows.reduce((sum, row) => sum + (row?.authenticatedGets ?? 0) - (row?.acceptedByDecision ?? 0), 0)
    if (lane.nativeRoutes && atNode > 0) (route.phase === 1 ? failures : pending).push(`${route.path}: ${atNode} authenticated GET receptions at Node`)
    if (!lane.nativeRoutes || route.phase !== 1) continue
    const inWindows = rows.reduce((sum, row) => sum + (row?.answeredWithoutNode ?? 0), 0)
    const inProbe = lane.probe?.find(row => row.path === route.path)?.native ?? 0
    if (inWindows + inProbe === 0) failures.push(`${route.path}: NOT_PROVEN, no native answer in the windows or the focused probe`)
  }
  const unmapped = measured.reduce((sum, window) => sum + window.unmapped.length, 0) + (lane.probe ?? []).reduce((sum, row) => sum + row.unmapped, 0)
  if (lane.nativeRoutes && unmapped > 0) failures.push(`${unmapped} Node receptions of migrated paths have no logged relay reason`)
  const fenceFailures = lane.liveState?.fenceFailures
  if (!Number.isSafeInteger(fenceFailures)) failures.push('fence failures were not counted')
  else if (fenceFailures > 0) failures.push(`${fenceFailures} live-state fence failures`)
  if (lane.liveState?.leaseExpiries == null) pending.push('lease expiries are not instrumented by this host')
  if (lane.errors?.length) failures.push(`${lane.errors.length} runner errors`)
  const verdict = failures.length ? 'FAIL' : pending.length ? 'PASS_PHASE1_ONLY' : 'PASS'
  return { status: acceptance ? verdict : `SMOKE_${verdict}`, acceptanceDuration: acceptance, failures, pending }
}

/** Flag-off lanes must keep today's Node receptions on the migrated paths. */
export function compareFlagOff(on, off) {
  const total = lane => (lane.windows ?? []).filter(row => ['idle', 'chat'].includes(row.name))
    .reduce((sum, window) => sum + window.routes.reduce((count, row) => count + row.nodeReceptions - row.shellProbes, 0), 0)
  return { mode: on.mode, nativeOn: total(on), nativeOff: total(off) }
}

const REQUEST_DOMAIN = 'codevalanche-backend-lifecycle-v1\0'
const RESPONSE_DOMAIN = 'codevalanche-backend-lifecycle-response-v1\0'
/** Signed lifecycle callback front for the measurement shell fixture, which
 * knows no live-state kinds: those are acknowledged and counted here, every
 * other message is forwarded unchanged. */
export async function startLiveStateCallbackFront({ capability, target }) {
  const key = Buffer.from(capability, 'hex'), stats = { forwarded: 0, liveState: {}, refused: 0, applied: {} }
  // The evidence host's receiver for the lifecycle control's part in live state, once it is up.
  let liveTarget = null
  const server = http.createServer((request, response) => {
    const chunks = []
    let size = 0
    request.on('data', chunk => { size += chunk.length; if (size > 262144) request.destroy(); else chunks.push(chunk) })
    request.on('end', () => void (async () => {
      const body = Buffer.concat(chunks), presented = request.headers['x-codevalanche-backend-signature']
      let kind = null
      try { kind = JSON.parse(body.toString('utf8')).kind ?? null } catch {}
      if (typeof kind === 'string' && kind.startsWith('liveState')) {
        const expected = createHmac('sha256', key).update(REQUEST_DOMAIN).update(body).digest('hex')
        if (typeof presented !== 'string' || presented.length !== expected.length || !timingSafeEqual(Buffer.from(presented), Buffer.from(expected))) {
          stats.refused++; response.writeHead(403); response.end('{"ok":false,"error":"measurement_signature_refused"}'); return
        }
        stats.liveState[kind] = (stats.liveState[kind] ?? 0) + 1
        let code = 200, bytes = Buffer.from('{"ok":true}')
        if (liveTarget) {
          const applied = await fetch(liveTarget + '/callback', { method: 'POST', headers: { 'content-type': 'application/json' }, body })
          code = applied.status; bytes = Buffer.from(await applied.arrayBuffer())
          stats.applied[code] = (stats.applied[code] ?? 0) + 1
        }
        const status = Buffer.alloc(2); status.writeUInt16BE(code)
        const signature = createHmac('sha256', key).update(RESPONSE_DOMAIN).update(status).update(createHash('sha256').update(body).digest()).update(bytes).digest('hex')
        response.writeHead(code, { 'content-type': 'application/json', 'x-codevalanche-backend-response-signature': signature }); response.end(bytes); return
      }
      stats.forwarded++
      const headers = { 'content-type': request.headers['content-type'] ?? 'application/json' }
      if (typeof presented === 'string') headers['x-codevalanche-backend-signature'] = presented
      const answer = await fetch(target + request.url, { method: request.method, headers, ...(request.method === 'POST' ? { body } : {}) })
      const forwarded = { 'content-type': answer.headers.get('content-type') ?? 'application/json' }
      const signature = answer.headers.get('x-codevalanche-backend-response-signature')
      if (signature !== null) forwarded['x-codevalanche-backend-response-signature'] = signature
      response.writeHead(answer.status, forwarded); response.end(Buffer.from(await answer.arrayBuffer()))
    })().catch(() => { if (!response.headersSent) response.writeHead(502); response.end() }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { origin: `http://127.0.0.1:${server.address().port}`, stats: () => structuredClone(stats),
    setLiveTarget(origin) { liveTarget = origin },
    async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) } }
}
