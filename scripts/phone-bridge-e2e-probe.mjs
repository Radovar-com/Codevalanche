#!/usr/bin/env node
// Phone bridge end-to-end probe.
//
// A scripted phone that speaks the real phone app's protocol (QR v3 envelope with
// optional relay block, SPKI-pinned HTTPS, HMAC-signed requests, relay AEAD over
// WebSocket with the phone's Origin) against ANY bridge host that speaks the shell
// host protocol (the Rust bridge: phone_bridge_host from codevalanche-phone-bridge). The bridge
// under test sits behind one small adapter: start / stop / openPairing /
// revokeDevice / listDevices (see phone-bridge-e2e/host-adapter.mjs).
//
//   node scripts/phone-bridge-e2e-probe.mjs --host-cmd <phone_bridge_host.exe>             # live relay
//   node scripts/phone-bridge-e2e-probe.mjs --host-cmd <phone_bridge_host.exe> --no-relay  # LAN only
//   node scripts/phone-bridge-e2e-probe.mjs --host-cmd <exe> [--host-arg <a> ...]
//   node scripts/phone-bridge-e2e-probe.mjs --json report.json
//
// Phone protocol source of truth (read-only): Codevalanche-Mobil
// src/features/transport/{pairingQr,bridgeClient,companionClient,pinnedFetch,
// companionRelayBootstrap,companionRelayContext,nativeRelayChannel,
// relayFetchAdapter}.ts and src/data/real/pagedRunEvents.ts.
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomBytes } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { parsePairingQrPayload, parseRelayDescriptor } from './phone-bridge-e2e/qr.mjs'
import { createPinnedHttpsTransport, probeBridge, pairOver, signedRequest } from './phone-bridge-e2e/wire.mjs'
import { openRelayChannel, createRelayTransport, createMemoryReplayStore, pairKeyDescriptor, deviceKeyDescriptor, companionRelaySocketOrigin } from './phone-bridge-e2e/relay-client.mjs'
import { startFakeEngine } from './phone-bridge-e2e/fake-engine.mjs'
import { createHostProcessAdapter } from './phone-bridge-e2e/host-adapter.mjs'

export const LIVE_RELAY_ORIGIN = 'wss://codevalanche-companion-relay.codevalanche.workers.dev'
const ID = /^[A-Za-z0-9_-]{1,128}$/

// ---------------------------------------------------------------------------
// reporting
// ---------------------------------------------------------------------------
class Report {
  constructor(log) { this.steps = []; this.log = log }
  async step(id, name, fn, { skipIf } = {}) {
    const row = { id, name, status: 'PASS', ms: 0, requests: 0, bytesIn: 0, bytesOut: 0, detail: '' }
    if (skipIf) { row.status = 'SKIP'; row.detail = skipIf; this.steps.push(row); this.log(row); return row }
    const meter = { requests: 0, bytesIn: 0, bytesOut: 0, notes: [] }
    const started = performance.now()
    try { const detail = await fn(meter); if (detail) meter.notes.push(detail) }
    catch (error) { row.status = 'FAIL'; meter.notes.push(`${error?.message ?? error}`) }
    row.ms = Math.round(performance.now() - started)
    Object.assign(row, { requests: meter.requests, bytesIn: meter.bytesIn, bytesOut: meter.bytesOut, detail: meter.notes.join('; ') })
    this.steps.push(row); this.log(row); return row
  }
  get failed() { return this.steps.filter(s => s.status === 'FAIL') }
}
const fmtBytes = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(2)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`
export function formatRow(row) {
  const traffic = row.requests ? ` | ${row.requests} req, in ${fmtBytes(row.bytesIn)}, out ${fmtBytes(row.bytesOut)}` : ''
  return `${row.status.padEnd(4)} ${row.id.padEnd(4)} ${row.name} (${row.ms} ms${traffic})${row.detail ? `\n         ${row.detail}` : ''}`
}
function assert(condition, message) { if (!condition) throw new Error(message) }

// ---------------------------------------------------------------------------
// a phone: one transport + one pairing; every call is signed and metered
// ---------------------------------------------------------------------------
class Phone {
  constructor(transport, pairing) { this.transport = transport; this.pairing = pairing }
  async send(meter, request, timeoutMs = 10000) {
    const res = await this.transport.request({ method: request.method, path: request.path, headers: request.headers, body: request.body, timeoutMs })
    if (meter) { meter.requests++; meter.bytesIn += res.bytes; meter.bytesOut += Buffer.byteLength(request.path) + Buffer.byteLength(request.body ?? '') }
    return res
  }
  get(meter, path, timeoutMs) { return this.send(meter, signedRequest(this.pairing, 'GET', path), timeoutMs) }
  post(meter, path, body, timeoutMs) { return this.send(meter, signedRequest(this.pairing, 'POST', path, body), timeoutMs) }
}

// ---------------------------------------------------------------------------
// the phone's parsers for what the reads return (companionClient.ts / liveCompanionCatalog.ts)
// ---------------------------------------------------------------------------
export function parseOptions(response) {
  const payload = response.json()
  assert(payload && Array.isArray(payload.workspaces), 'workspace_catalog_invalid')
  const workspaces = payload.workspaces.filter(w => w && typeof w.id === 'string' && w.id && typeof w.rootDir === 'string' && w.rootDir)
  const conversations = (Array.isArray(payload.conversations) ? payload.conversations : []).map((c) => {
    if (!c || typeof c.id !== 'string' || !c.id.trim() || typeof c.workspaceId !== 'string' || !c.workspaceId.trim() || typeof c.title !== 'string' || !c.title.trim()) return null
    const messages = (Array.isArray(c.messages) ? c.messages : []).filter(m => m && typeof m.id === 'string' && m.id && (m.role === 'user' || m.role === 'assistant') && typeof m.body === 'string' && m.body && typeof m.createdAt === 'string' && m.createdAt)
    return { id: c.id.trim(), workspaceId: c.workspaceId.trim(), title: c.title.trim(), lastRunId: typeof c.lastRunId === 'string' && c.lastRunId ? c.lastRunId : null, messages }
  }).filter(Boolean)
  return { workspaces, conversations, defaultModelId: payload.defaults?.modelId ?? null, defaultWorkspaceRoot: payload.defaults?.workspaceRoot ?? workspaces[0]?.rootDir ?? null,
    protocol: payload.companionProtocol ?? null, fingerprint: response.header('x-codevalanche-fingerprint'), longPolled: response.header('x-codevalanche-long-poll') === '1' }
}

// paged run events reader, a port of src/data/real/pagedRunEvents.ts (+ sha256 check on detail)
function readPage(payload, runId, afterSeq) {
  const page = payload?.page
  assert(payload?.ok === true && page && typeof page === 'object', 'page_invalid')
  assert(page.v === 1, 'page_version_unsupported')
  assert(page.afterSeq === afterSeq, 'page_cursor_mismatch')
  const safe = (v) => Number.isSafeInteger(v) && v >= 0
  assert(safe(page.nextAfterSeq) && safe(page.headSeq) && typeof page.complete === 'boolean' && Array.isArray(page.events), 'page_invalid')
  page.events.forEach((e, i) => assert(e && e.runId === runId && e.seq === afterSeq + i + 1 && typeof e.kind === 'string', 'page_not_contiguous'))
  const end = afterSeq + page.events.length
  if (page.gap) assert(page.gap.reason === 'detail_required' && page.gap.ref?.runId === runId && page.gap.ref.seq === end + 1 && safe(page.gap.bytes), 'page_gap_invalid')
  assert(page.nextAfterSeq === (page.gap ? page.gap.ref.seq : end), 'page_next_cursor_mismatch')
  return page
}
async function readDetail(phone, meter, runId, gap) {
  const parts = []; let offset = 0, digest = null
  while (offset < gap.bytes) {
    const q = new URLSearchParams({ pageVersion: '1', seq: String(gap.ref.seq), offset: String(offset) })
    if (gap.ref.journalLogId) q.set('journalLogId', gap.ref.journalLogId)
    const res = await phone.get(meter, `/mirror/runs/${encodeURIComponent(runId)}/events/detail?${q}`)
    assert(res.ok, `detail_http_${res.status}`)
    const payload = res.json(), d = payload?.detail
    assert(payload?.ok === true && d?.v === 1 && d.ref?.seq === gap.ref.seq && d.ref.runId === runId && d.offset === offset && d.totalBytes === gap.bytes && d.nextOffset > offset && d.encoding === 'base64' && typeof d.chunk === 'string' && /^[a-f0-9]{64}$/.test(d.sha256), 'detail_invalid')
    const bytes = Buffer.from(d.chunk, 'base64')
    assert(bytes.length === d.nextOffset - d.offset, 'detail_chunk_truncated')
    digest = d.sha256; parts.push(bytes); offset = d.nextOffset
  }
  const all = Buffer.concat(parts)
  assert(createHash('sha256').update(all).digest('hex') === digest, 'detail_digest_mismatch')
  const event = JSON.parse(all.toString('utf8'))
  assert(event.runId === runId && event.seq === gap.ref.seq && typeof event.kind === 'string', 'detail_event_mismatch')
  return event
}
/** Follow a run to its terminal event: paged reads, then held (long-poll) reads once caught up. */
export async function followRun(phone, meter, runId, { deadlineMs = 30000, waitMs = 2000, stop = (events) => events.some(e => e.kind === 'run.finished' || e.kind === 'run.failed' || e.kind === 'run.cancelled') } = {}) {
  const events = []; let afterSeq = 0, caughtUp = false, held = 0, longPolled = 0, pages = 0, details = 0
  const started = performance.now()
  while (!stop(events)) {
    assert(performance.now() - started < deadlineMs, `run_did_not_finish_in_${deadlineMs}ms (seen ${events.length} events)`)
    const q = new URLSearchParams({ afterSeq: String(afterSeq), pageVersion: '1', pageSize: '128' })
    const holding = caughtUp && waitMs > 0
    if (holding) { q.set('since', String(afterSeq)); q.set('wait', String(waitMs)); held++ }
    const res = await phone.get(meter, `/mirror/runs/${encodeURIComponent(runId)}/events?${q}`, holding ? waitMs + 10000 : 10000)
    assert(res.ok, `events_http_${res.status}`)
    if (res.header('x-codevalanche-long-poll') === '1') longPolled++
    const page = readPage(res.json(), runId, afterSeq); pages++
    if (page.events.length) { events.push(...page.events); afterSeq = page.events.at(-1).seq }
    if (page.gap) { events.push(await readDetail(phone, meter, runId, page.gap)); afterSeq = page.gap.ref.seq; details++ }
    caughtUp = page.complete && !page.gap
  }
  return { events, pages, details, held, longPolled, ms: Math.round(performance.now() - started) }
}

// ---------------------------------------------------------------------------
// the probe
// ---------------------------------------------------------------------------
/**
 * @param {object} options
 * @param {object} options.adapter       bridge-under-test adapter (host-adapter.mjs interface)
 * @param {string|null} options.relayOrigin  wss origin of the relay, or null for LAN only
 * @param {(row) => void} [options.log]
 * @param {string} [options.workDir]     parent for the temp profile (default os tmpdir)
 */
export async function runProbe({ adapter, relayOrigin = LIVE_RELAY_ORIGIN, log = () => {}, workDir = tmpdir(), engineStepMs = 120, relayWaitMs = 20000 }) {
  const report = new Report(log)
  const profileDir = mkdtempSync(join(workDir, 'phone-bridge-e2e-'))
  const launchToken = `probe-${randomBytes(12).toString('hex')}`
  const projectDir = join(profileDir, 'project'); mkdirSync(projectDir)
  const engine = await startFakeEngine({ launchToken, workspaceRoot: projectDir, stepMs: engineStepMs })
  const S = {}   // shared state between steps
  const relayExpected = Boolean(relayOrigin)
  try {
    await report.step('0', `start bridge (${adapter.name}) with fake engine${relayExpected ? ' + fresh relay room' : ''}`, async () => {
      const started = await adapter.start({ profileDir, engineUrl: engine.url, launchToken, relayOrigin })
      assert(started.state?.status === 'ready', `bridge status ${started.state?.status} ${started.state?.error ?? ''} ${adapter.diagnostics ?? ''}`)
      assert(started.state.pairing === 'available', `pairing ${started.state.pairing}`)
      S.started = started
      return `port ${started.port}, endpoints ${JSON.stringify(started.state.endpoints)}`
    })
    if (!S.started) return await finish()

    // 1 -- QR
    await report.step('1', 'open pairing; parse the QR like the phone (v3 envelope, relay block); pin TLS spki', async (m) => {
      const opened = await adapter.openPairing()
      assert(opened?.ok === true, `openPairing ${JSON.stringify(opened)}`)
      const qr = parsePairingQrPayload(opened.qrPayload)
      assert(qr, 'the phone parser refused the QR payload')
      assert(qr.version === 3 && qr.nonce, 'QR is not a v3 envelope with a nonce')
      assert(qr.code === opened.code, 'QR code differs from the code the bridge reported')
      assert(qr.tlsSpkiSha256 === S.started.tls.spkiSha256, 'QR pin differs from the served certificate pin')
      if (relayExpected) {
        assert(qr.relay, 'relay is configured but the QR carries no relay block (relay not connected within the pairing window?)')
        assert(new URL(qr.relay.url).origin === new URL(relayOrigin).origin, 'relay block url is not the configured relay')
      } else assert(!qr.relay, 'relay is OFF but the QR carries a relay block')
      S.qr = qr; S.opened = opened
      // find the first advertised endpoint that answers, pinned, with an open pairing window
      for (const endpoint of qr.endpoints) {
        const transport = createPinnedHttpsTransport(endpoint, qr.tlsSpkiSha256)
        const t0 = performance.now(), health = await probeBridge(transport)
        m.requests++
        if (!health.reachable) { m.notes.push(`endpoint ${endpoint} unreachable`); continue }
        assert(health.pairingOpen === true, '/health says the pairing window is closed')
        S.transport = transport; S.endpoint = endpoint
        return `endpoint ${endpoint} reachable in ${Math.round(performance.now() - t0)} ms, bridgeId ${qr.bridgeId}${qr.relay ? ', relay block ok' : ', no relay block'}`
      }
      throw new Error('no advertised endpoint answered over the pinned transport')
    })
    const lanReady = Boolean(S.transport)

    // 2 -- pair (scanned nonce)
    await report.step('2', 'pair over LAN with the scanned nonce (POST /pair); keep deviceId/secret', async (m) => {
      const res = await pairOver(S.transport, { nonce: S.qr.nonce }, 'probe phone A'); m.requests++; m.bytesIn += res.bytes
      assert(res.status === 200, `POST /pair -> ${res.status} ${res.text()}`)
      const body = res.json()
      assert(body.ok === true && ID.test(body.deviceId) && typeof body.deviceSecret === 'string' && /^[a-f0-9]{64}$/.test(body.deviceSecret), 'pair reply lacks ok/deviceId/64-hex deviceSecret')
      let relay = null
      if (body.relay !== undefined) { relay = parseRelayDescriptor(body.relay); assert(relay, `pair reply relay block rejected by the phone parser: ${JSON.stringify(body.relay)}`) }
      if (relayExpected) assert(relay, 'relay configured but /pair reply has no relay block')
      if (relay) assert(relay.roomId === S.qr.relay?.roomId && relay.url === S.qr.relay?.url, 'pair reply relay block disagrees with the QR relay block')
      S.A = { deviceId: body.deviceId, deviceSecret: body.deviceSecret, relay }
      S.phoneA = new Phone(S.transport, S.A)
      return `deviceId ${body.deviceId}, host ${body.host ?? '-'}${relay ? `, relay epoch ${relay.epoch}` : ''}`
    }, { skipIf: lanReady ? null : 'no endpoint reachable' })

    await report.step('2b', 'the spent nonce is refused (401) and the pairing window is closed', async (m) => {
      const res = await pairOver(S.transport, { nonce: S.qr.nonce }, 'probe replay'); m.requests++
      assert(res.status === 401, `second redemption -> ${res.status}`)
      const health = await probeBridge(S.transport); assert(health.pairingOpen === false, '/health still advertises an open window')
    }, { skipIf: S.A ? null : 'not paired' })

    // 3 -- signed reads
    await report.step('3', 'signed reads: options, conversations list, one conversation\'s messages, models, runs', async (m) => {
      const options = await S.phoneA.get(m, '/companion/options')
      assert(options.ok, `GET /companion/options -> ${options.status} ${options.text().slice(0, 200)}`)
      const parsed = parseOptions(options)
      assert(parsed.workspaces.length >= 1 && parsed.workspaces[0].rootDir === projectDir, 'workspace catalog does not carry the engine workspace')
      assert(parsed.conversations.length >= 1, 'conversation list empty')
      const conversation = parsed.conversations.find(c => c.id === 'conv_seed'); assert(conversation, 'seed conversation missing')
      assert(conversation.messages.length === 2 && conversation.messages[1].body === 'Hello back', 'conversation messages differ from the engine\'s')
      assert(parsed.protocol?.agentRunEventsPageVersions?.includes(1), 'options lack companionProtocol.agentRunEventsPageVersions [1]')
      assert(Number.isSafeInteger(parsed.protocol?.companionBridgeProtocolVersion), 'options lack companionProtocol.companionBridgeProtocolVersion')
      const models = await S.phoneA.get(m, '/companion/models'); assert(models.ok, `GET /companion/models -> ${models.status}`)
      assert(models.json().models?.[0]?.id === 'echo-model', 'models catalog does not carry echo-model')
      const runs = await S.phoneA.get(m, '/mirror/runs'); assert(runs.ok && Array.isArray(runs.json().runs), `GET /mirror/runs -> ${runs.status}`)
      S.options = parsed
      return `${parsed.workspaces.length} workspace(s), ${parsed.conversations.length} conversation(s), 2 messages in conv_seed`
    }, { skipIf: S.A ? null : 'not paired' })

    await report.step('3b', 'long-poll the options catalog: fingerprint header, held request honoured', async (m) => {
      const first = await S.phoneA.get(m, '/companion/options?wait=700&fingerprint=')
      assert(first.ok, `first long-poll -> ${first.status}`)
      const fp = first.header('x-codevalanche-fingerprint'); assert(fp, 'no x-codevalanche-fingerprint header')
      assert(first.header('x-codevalanche-long-poll') === '1', 'no x-codevalanche-long-poll marker')
      const held = await S.phoneA.get(m, `/companion/options?wait=700&fingerprint=${encodeURIComponent(fp)}`, 20000)
      assert(held.ok && held.header('x-codevalanche-long-poll') === '1', `held read -> ${held.status}`)
      assert(held.ms >= 600, `catalog unchanged but the request returned after only ${Math.round(held.ms)} ms (wait=700)`)
      S.fingerprint = fp
      return `first ${Math.round(first.ms)} ms, held ${Math.round(held.ms)} ms`
    }, { skipIf: S.A ? null : 'not paired' })

    // 4 -- signed write + follow
    await report.step('4', 'signed write starts a run on the echo engine; follow events (paged + long-poll) to the end', async (m) => {
      const prompt = `probe prompt ${randomBytes(4).toString('hex')}`
      const request = signedRequest(S.A, 'POST', '/companion/runs', { workspaceRoot: projectDir, prompt, modelId: 'echo-model', admissionKey: `probe_${randomBytes(6).toString('hex')}`, conversationId: 'conv_seed' })
      const started = await S.phoneA.send(m, request, 20000)
      assert(started.status === 200 || started.status === 202, `POST /companion/runs -> ${started.status} ${started.text().slice(0, 200)}`)
      const runId = started.json().runId
      assert(ID.test(runId ?? ''), 'run start reply carries no runId')
      assert(engine.runsStarted === 1, `engine saw ${engine.runsStarted} run creations`)
      S.run = { id: runId, request, prompt, status: started.status }
      const followed = await followRun(S.phoneA, m, runId, { waitMs: 2000 })
      const kinds = followed.events.map(e => e.kind)
      assert(kinds.at(-1) === 'run.finished', `run ended with ${kinds.at(-1)}`)
      assert(followed.events.every((e, i) => e.seq === i + 1), 'events not contiguous')
      const resolved = followed.events.find(e => e.kind === 'tool.resolved' && e.payload?.output?.text)
      assert(resolved?.payload.output.text === `echo: ${prompt}`, 'echo text missing from the events')
      assert(followed.details >= 1, 'the oversized event did not go through the detail route')
      assert(followed.longPolled >= 1, 'no event read was held as a long-poll')
      const legacy = await S.phoneA.get(m, `/mirror/runs/${runId}/events`)
      assert(legacy.ok && legacy.json().events?.length === followed.events.length, 'legacy full-log read disagrees with the paged one')
      const after = parseOptions(await S.phoneA.get(m, '/companion/options'))
      const conv = after.conversations.find(c => c.id === 'conv_seed')
      assert(conv.lastRunId === runId && conv.messages.some(x => x.body === `echo: ${prompt}`), 'conversation catalog did not pick up the finished run')
      S.followed = followed
      return `run ${runId} (HTTP ${started.status}), ${followed.events.length} events in ${followed.ms} ms: ${followed.pages} pages, ${followed.details} detail read(s), ${followed.held} held/${followed.longPolled} long-polled; legacy full-log read ${fmtBytes(legacy.bytes)}`
    }, { skipIf: S.A ? null : 'not paired' })

    // 5 -- single use
    await report.step('5', 'a second write with the same signature is refused (single use)', async (m) => {
      const replay = await S.phoneA.send(m, S.run.request, 20000)
      assert(replay.status === 409 && replay.json().error === 'signature_already_used', `replay -> ${replay.status} ${replay.text().slice(0, 120)}`)
      const tampered = { ...S.run.request, body: JSON.stringify({ ...JSON.parse(S.run.request.body), prompt: 'tampered' }) }
      const forged = await S.phoneA.send(m, tampered, 20000)
      assert(forged.status === 401, `same signature, different body -> ${forged.status}`)
      assert(engine.runsStarted === 1, `engine saw ${engine.runsStarted} run creations after the replay`)
      return 'replay 409 signature_already_used; tampered body 401; engine still saw 1 run'
    }, { skipIf: S.run ? null : 'no write to replay' })

    // 7 (device A over the relay) runs BEFORE the revoke, because a revoked device can no longer read
    let relayA = null
    await report.step('7', 'relay: open WebSocket with Origin https://<relay host>, authenticate as the paired device, repeat the reads', async (m) => {
      const observed = {}
      const t0 = performance.now(); let lastError
      for (let attempt = 0; performance.now() - t0 < relayWaitMs; attempt++) {
        try {
          const channel = await openRelayChannel({ url: S.A.relay.url, device: deviceKeyDescriptor(S.A.relay, S.A), replayStore: S.replayA ??= createMemoryReplayStore(), observed })
          relayA = { channel, transport: createRelayTransport(channel, S.endpoint), observed, connectMs: Math.round(performance.now() - t0), attempts: attempt + 1 }
          break
        } catch (error) { lastError = error; await new Promise(r => setTimeout(r, 800)) }
      }
      assert(relayA, `could not authenticate on the relay within ${relayWaitMs} ms: ${lastError?.message}`)
      assert(relayA.observed.origin === companionRelaySocketOrigin(S.A.relay.url), 'Origin not the relay https origin')
      S.phoneAR = new Phone(relayA.transport, S.A)
      const options = await S.phoneAR.get(m, '/companion/options'); assert(options.ok, `relay GET /companion/options -> ${options.status}`)
      const parsed = parseOptions(options)
      assert(parsed.conversations.find(c => c.id === 'conv_seed')?.messages.length >= 2, 'conversation messages missing over the relay')
      const runs = await S.phoneAR.get(m, '/mirror/runs'); assert(runs.ok && runs.json().runs.length >= 1, 'run list over the relay failed')
      const first = await S.phoneAR.get(m, '/companion/options?wait=700&fingerprint=')
      const fp = first.header('x-codevalanche-fingerprint'); assert(first.ok && fp && first.header('x-codevalanche-long-poll') === '1', 'long-poll headers did not survive the relay (phone adapter whitelists them)')
      const held = await S.phoneAR.get(m, `/companion/options?wait=700&fingerprint=${encodeURIComponent(fp)}`, 20000); assert(held.ok && held.ms >= 600, 'held read over the relay did not wait')
      const followed = await followRun(S.phoneAR, m, S.run.id, { waitMs: 0 })
      assert(followed.events.length === S.followed.events.length && followed.details >= 1, 'finished run events over the relay differ (incl. oversized detail event)')
      return `connected in ${relayA.connectMs} ms (${relayA.attempts} attempt(s)), Origin ${relayA.observed.origin}; finished run read back through the relay: ${followed.events.length} events, ${followed.pages} pages, ${followed.details} detail read(s)`
    }, { skipIf: !relayExpected ? 'relay off' : !S.run ? 'no paired device / run' : !S.A.relay ? 'pair reply carried no relay block' : null })

    // 6 -- revoke
    await report.step('6', 'revoke the device on the bridge: the next signed read is refused', async (m) => {
      const revoked = await adapter.revokeDevice(S.A.deviceId)
      assert(revoked?.ok === true, `revoke -> ${JSON.stringify(revoked)}`)
      const read = await S.phoneA.get(m, '/companion/options')
      assert(read.status === 401, `read after revoke -> ${read.status}`)
      const write = await S.phoneA.post(m, '/companion/runs', { workspaceRoot: projectDir, prompt: 'after revoke', modelId: 'echo-model' })
      assert(write.status === 401, `write after revoke -> ${write.status}`)
      assert(engine.runsStarted === 1, 'a revoked device started a run')
      const listed = await adapter.listDevices(); assert(!listed.devices?.some(d => d.deviceId === S.A.deviceId), 'revoked device still listed')
      return 'read 401, write 401, device gone from the registry'
    }, { skipIf: S.A ? null : 'not paired' })

    await report.step('6r', 'relay: the revoked device is refused on the relay too (open channel and a fresh connection)', async (m) => {
      const refusals = []
      try {
        const res = await S.phoneAR.get(m, '/companion/options', 9000)
        assert(res.status === 401, `open relay channel still served the revoked device: ${res.status}`)
        refusals.push('open channel: 401')
      } catch (error) { if (/still served/.test(error.message)) throw error; refusals.push(`open channel: ${error.message}`) }
      try {
        const fresh = await openRelayChannel({ url: S.A.relay.url, device: deviceKeyDescriptor(S.A.relay, S.A), replayStore: createMemoryReplayStore() })
        const t = createRelayTransport(fresh, S.endpoint)
        try { const res = await new Phone(t, S.A).get(m, '/companion/options', 9000); assert(res.status === 401, `fresh relay connection served the revoked device: ${res.status}`); refusals.push('fresh connection: 401') }
        finally { fresh.close() }
      } catch (error) { if (/served the revoked/.test(error.message)) throw error; refusals.push(`fresh connection: ${error.message}`) }
      return refusals.join('; ')
    }, { skipIf: relayA ? null : 'no relay session' })
    relayA?.channel.close()

    // 7p -- the real phone path for a QR with a relay block: pair THROUGH the relay with the pair key
    await report.step('7p', 'relay pairing as the phone does for a QR with a relay block: pair key -> POST /pair -> device key -> reads -> revoke', async (m) => {
      let qr, tries = 0
      for (; tries < 6 && !qr?.relay; tries++) {
        const opened = await adapter.openPairing(); assert(opened?.ok, `openPairing ${JSON.stringify(opened)}`)
        qr = parsePairingQrPayload(opened.qrPayload)
        if (!qr?.relay) await new Promise(r => setTimeout(r, 1500))
      }
      assert(qr?.relay, 'a fresh QR carries no relay block after 6 tries')
      if (tries > 1) m.notes.push(`relay block only on QR attempt ${tries}`)
      const store = createMemoryReplayStore(), observed = {}
      const t0 = performance.now()
      const pairChannel = await openRelayChannel({ url: qr.relay.url, device: pairKeyDescriptor(qr), replayStore: store, observed })
      let reply
      try {
        const body = JSON.stringify({ nonce: qr.nonce, name: 'probe phone B (relay)' })
        const res = await createRelayTransport(pairChannel, qr.endpoints[0]).request({ method: 'POST', path: '/pair', headers: { 'content-type': 'application/json' }, body, timeoutMs: 15000 })
        m.requests++; m.bytesIn += res.bytes
        assert(res.status === 200 && res.header('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json', `relay /pair -> ${res.status} ${res.header('content-type')}`)
        reply = res.json()
      } finally { pairChannel.close() }
      const issued = parseRelayDescriptor(reply.relay)
      assert(reply.ok === true && ID.test(reply.deviceId) && /^[a-f0-9]{64}$/.test(reply.deviceSecret) && issued && issued.url === qr.relay.url && issued.roomId === qr.relay.roomId, `relay pair reply invalid: ${JSON.stringify({ ...reply, deviceSecret: '...' })}`)
      const B = { deviceId: reply.deviceId, deviceSecret: reply.deviceSecret }
      const pairMs = Math.round(performance.now() - t0)
      let channel, lastError; const t1 = performance.now()
      for (let i = 0; performance.now() - t1 < relayWaitMs; i++) {
        try { channel = await openRelayChannel({ url: issued.url, device: deviceKeyDescriptor(issued, B), replayStore: store, observed }); break } catch (error) { lastError = error; await new Promise(r => setTimeout(r, 800)) }
      }
      assert(channel, `device key never authenticated on the relay: ${lastError?.message}`)
      try {
        const phone = new Phone(createRelayTransport(channel, qr.endpoints[0]), B)
        const options = await phone.get(m, '/companion/options'); assert(options.ok && parseOptions(options).conversations.length >= 1, `device-key read -> ${options.status}`)
        const revoked = await adapter.revokeDevice(B.deviceId); assert(revoked?.ok === true, 'revoke B failed')
        let after
        try { after = (await phone.get(m, '/companion/options', 9000)).status } catch (error) { after = `error ${error.message}` }
        assert(after === 401 || String(after).startsWith('error'), `relay read after revoke -> ${after}`)
        return `paired through the relay in ${pairMs} ms; device-key read ok; after revoke: ${after}`
      } finally { channel.close() }
    }, { skipIf: relayExpected && S.started ? null : 'relay off' })

    // 2c -- the typed-code path (a phone that cannot scan), after everything else
    await report.step('2c', 'pair over LAN with the typed six-digit code; signed read; revoke', async (m) => {
      const opened = await adapter.openPairing(); assert(opened?.ok, `openPairing ${JSON.stringify(opened)}`)
      const res = await pairOver(S.transport, { code: opened.code }, 'probe phone C (code)'); m.requests++
      assert(res.status === 200, `POST /pair with code -> ${res.status}`)
      const C = res.json(); const phone = new Phone(S.transport, C)
      const read = await phone.get(m, '/companion/options'); assert(read.ok, `read as C -> ${read.status}`)
      assert((await adapter.revokeDevice(C.deviceId)).ok === true, 'revoke C failed')
      assert((await phone.get(m, '/companion/options')).status === 401, 'C still served after revoke')
    }, { skipIf: lanReady ? null : 'no endpoint reachable' })
  } catch (error) {
    report.steps.push({ id: 'x', name: 'probe crashed', status: 'FAIL', ms: 0, requests: 0, bytesIn: 0, bytesOut: 0, detail: String(error?.stack ?? error) })
  }
  return await finish()

  async function finish() {
    try { await adapter.stop() } catch { /* already gone */ }
    await engine.close()
    // our own temp profile; guarded so a bad path can never delete anything else
    if (basename(profileDir).startsWith('phone-bridge-e2e-') && resolve(dirname(profileDir)) === resolve(workDir)) rmSync(profileDir, { recursive: true, force: true })
    const failed = report.failed.length
    return { ok: failed === 0, steps: report.steps, summary: `${report.steps.filter(s => s.status === 'PASS').length} pass, ${failed} fail, ${report.steps.filter(s => s.status === 'SKIP').length} skip` }
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = { relay: LIVE_RELAY_ORIGIN, hostArgs: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--no-relay') out.relay = null
    else if (a === '--relay') out.relay = argv[++i]
    else if (a === '--host-cmd') out.hostCmd = argv[++i]
    else if (a === '--host-arg') out.hostArgs.push(argv[++i])
    else if (a === '--json') out.json = argv[++i]
    else if (a === '--help' || a === '-h') out.help = true
    else throw new Error(`unknown argument ${a}`)
  }
  return out
}
if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || !args.hostCmd) { console.log('usage: phone-bridge-e2e-probe.mjs --host-cmd exe [--host-arg a ...] [--no-relay | --relay wss://origin] [--json file]'); process.exit(args.help ? 0 : 2) }
  const adapter = createHostProcessAdapter({ command: args.hostCmd, args: args.hostArgs, label: basename(args.hostCmd) })
  const result = await runProbe({ adapter, relayOrigin: args.relay, log: (row) => console.log(formatRow(row)) })
  console.log(`\n${result.ok ? 'ALL PASS' : 'FAILED'}: ${result.summary}`)
  if (args.json) writeFileSync(args.json, JSON.stringify(result, null, 2))
  process.exit(result.ok ? 0 : 1)
}
