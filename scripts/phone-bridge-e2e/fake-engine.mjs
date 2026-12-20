// A fake / echo Codevalanche desktop engine: the HTTP upstream the phone bridge
// proxies to (`/api/codevalanche-desktop/...`). It only answers the routes a phone
// session uses, requires the desktop launch-token header like the real engine,
// and "runs" an echo agent: events appear over time, one of them oversized so the
// paged reader must go through the detail (gap) route.
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'

export const LAUNCH_TOKEN_HEADER = 'x-codevalanche-desktop-launch-token'
const BASE = '/api/codevalanche-desktop'
const PAGE_BYTES_LIMIT = 200 * 1024   // bridge refuses pages over 256 KiB
const DETAIL_CHUNK = 96 * 1024

export async function startFakeEngine({ launchToken, workspaceRoot, stepMs = 120, bigEventBytes = 300 * 1024, host = '127.0.0.1' }) {
  const nowIso = () => new Date().toISOString()
  const runs = new Map()                // runId -> {events:[], state}
  const calls = []                      // every request, for assertions
  let runCounter = 0
  const conversations = [{
    id: 'conv_seed', workspaceId: 'ws_probe', title: 'Seed conversation', updatedAt: '2026-12-17T09:00:00.000Z',
    lastRunId: null, modelId: 'echo-model', permissionMode: null, reasoningEffort: null, pinned: false,
    messages: [
      { id: 'msg_seed_1', role: 'user', body: 'Hello from the desktop', createdAt: '2026-12-17T08:59:00.000Z', modelId: 'echo-model' },
      { id: 'msg_seed_2', role: 'assistant', body: 'Hello back', createdAt: '2026-12-17T09:00:00.000Z', modelId: 'echo-model' },
    ],
  }]

  const ev = (run, kind, payload = {}) => {
    const event = { v: 1, runId: run.id, seq: run.events.length + 1, ts: nowIso(), kind, payload }
    run.events.push(event); return event
  }
  function newRun() {
    const run = { id: `run_probe_${++runCounter}`, events: [], timers: [], prompt: null, finished: false, started: false }
    ev(run, 'run.started', { objective: 'probe', engine: { selectedModelId: 'echo-model' } })
    runs.set(run.id, run); return run
  }
  function execute(run) {
    if (run.started) return
    run.started = true
    const echo = `echo: ${run.prompt ?? ''}`
    const steps = [
      () => ev(run, 'tool.started', { toolCallId: 't1', capabilityId: 'shell.run' }),
      () => ev(run, 'tool.stdout', { toolCallId: 't1', chunk: 'building…\n' }),
      () => ev(run, 'tool.stdout', { toolCallId: 't1', chunk: 'x'.repeat(bigEventBytes) }),
      () => ev(run, 'tool.stdout', { toolCallId: 't1', chunk: 'done\n' }),
      () => ev(run, 'tool.exited', { toolCallId: 't1', exitCode: 0 }),
      () => ev(run, 'tool.started', { toolCallId: 't2', capabilityId: 'model.invoke' }),
      () => ev(run, 'tool.resolved', { toolCallId: 't2', capabilityId: 'model.invoke', output: { text: echo } }),
      () => {
        ev(run, 'run.finished', {})
        run.finished = true
        const conversation = conversations[0]
        conversation.lastRunId = run.id; conversation.updatedAt = nowIso()
        conversation.messages.push({ id: `msg_${run.id}_u`, role: 'user', body: run.prompt ?? '', createdAt: nowIso(), modelId: 'echo-model' },
          { id: `msg_${run.id}_a`, role: 'assistant', body: echo, createdAt: nowIso(), modelId: 'echo-model' })
      },
    ]
    steps.forEach((step, index) => run.timers.push(setTimeout(step, stepMs * (index + 1))))
  }

  const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  const readBody = (req) => new Promise((resolve) => { const parts = []; req.on('data', (c) => parts.push(c)); req.on('end', () => resolve(Buffer.concat(parts).toString('utf8'))) })
  const size = (value) => Buffer.byteLength(JSON.stringify(value))

  function pageFor(run, afterSeq, pageSize) {
    const headSeq = run.events.length
    const events = []; let bytes = 0, gap
    for (let seq = afterSeq + 1; seq <= headSeq && events.length < pageSize; seq++) {
      const event = run.events[seq - 1], eventBytes = size(event)
      if (eventBytes > PAGE_BYTES_LIMIT) { gap = { reason: 'detail_required', ref: { runId: run.id, seq }, bytes: eventBytes }; break }
      if (bytes + eventBytes > PAGE_BYTES_LIMIT) break
      events.push(event); bytes += eventBytes
    }
    const nextAfterSeq = gap ? gap.ref.seq : afterSeq + events.length
    return { v: 1, afterSeq, nextAfterSeq, headSeq, complete: nextAfterSeq === headSeq, events, ...(gap ? { gap } : {}) }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://engine.invalid')
    const body = req.method === 'POST' ? await readBody(req) : ''
    calls.push({ method: req.method, path: url.pathname, search: url.search, body })
    if (req.headers[LAUNCH_TOKEN_HEADER] !== launchToken) return json(res, 401, { ok: false, error: 'launch_token_required' })
    const path = url.pathname
    if (req.method === 'GET' && path === `${BASE}/agent/companion`) {
      return json(res, 200, { ok: true,
        workspaces: [{ id: 'ws_probe', name: 'Probe project', rootDir: workspaceRoot }],
        conversations, defaults: { workspaceRoot, modelId: 'echo-model' } })
    }
    if (req.method === 'GET' && path === `${BASE}/models`) {
      return json(res, 200, { ok: true, models: [{ id: 'echo-model', label: 'Echo (fake engine)', provider: 'fake', modelChoice: null, accountConnections: [] }] })
    }
    if (req.method === 'GET' && path === `${BASE}/agent/runs`) {
      return json(res, 200, { ok: true, runs: [...runs.values()].map((r) => ({ runId: r.id, status: r.finished ? 'finished' : 'running', eventCount: r.events.length })) })
    }
    if (req.method === 'POST' && path === `${BASE}/agent/runs`) {
      const run = newRun()
      return json(res, 200, { ok: true, runId: run.id })
    }
    const m = /^\/api\/codevalanche-desktop\/agent\/runs\/([A-Za-z0-9_-]+)\/(input|run|events|events\/detail)$/.exec(path)
    if (m) {
      const run = runs.get(m[1])
      if (!run) return json(res, 404, { ok: false, error: 'run_not_found' })
      if (req.method === 'POST' && m[2] === 'input') {
        try { run.prompt = JSON.parse(body)?.toolInput?.prompt ?? null } catch { /* keep null */ }
        return json(res, 200, { ok: true })
      }
      if (req.method === 'POST' && m[2] === 'run') { execute(run); return json(res, 200, { ok: true, state: 'running' }) }
      if (req.method === 'GET' && m[2] === 'events') {
        if (!url.searchParams.has('pageVersion')) return json(res, 200, { ok: true, events: run.events })
        return json(res, 200, { ok: true, page: pageFor(run, Number(url.searchParams.get('afterSeq')), Number(url.searchParams.get('pageSize') ?? 128)) })
      }
      if (req.method === 'GET' && m[2] === 'events/detail') {
        const seq = Number(url.searchParams.get('seq')), offset = Number(url.searchParams.get('offset'))
        const event = run.events[seq - 1]
        if (!event) return json(res, 404, { ok: false, error: 'event_not_found' })
        const bytes = Buffer.from(JSON.stringify(event), 'utf8'), next = Math.min(bytes.length, offset + DETAIL_CHUNK)
        return json(res, 200, { ok: true, detail: { v: 1, ref: { runId: run.id, seq }, totalBytes: bytes.length, offset, nextOffset: next,
          sha256: createHash('sha256').update(bytes).digest('hex'), encoding: 'base64', chunk: bytes.subarray(offset, next).toString('base64'), complete: next === bytes.length } })
      }
    }
    return json(res, 404, { ok: false, error: 'fake_engine_route_unknown' })
  })
  await new Promise((resolve) => server.listen(0, host, resolve))
  return {
    url: `http://${host}:${server.address().port}`,
    calls,
    get runsStarted() { return calls.filter((c) => c.method === 'POST' && c.path === `${BASE}/agent/runs`).length },
    run: (id) => runs.get(id),
    async close() {
      for (const run of runs.values()) run.timers.forEach(clearTimeout)
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
