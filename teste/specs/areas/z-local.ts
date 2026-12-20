// Zona Z — Modele locale. Un server fals compatibil OpenAI pornit de probă pe 127.0.0.1, port liber.
// Nu descarcă modele, nu atinge LM Studio-ul real al lui Maintainer (portul 1234 nu este folosit).
import { expect, type TestInfo } from '@playwright/test'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { JourneyApp } from '../../lib/user-journeys'
import { call, evidence } from './z-comun'
import { patchProvider, writeChange } from './z-setari'

export type LocalProvider = 'lmstudio' | 'openai-compatible-local'
export type Behavior =
  | { kind: 'models'; data: unknown[] }
  | { kind: 'status'; status: number; body?: string }
  | { kind: 'garbage' }
  | { kind: 'hang' }
  | { kind: 'huge'; bytes: number }
  | { kind: 'json'; body: unknown }

export type FakeServer = {
  port: number; base: string; requests: { method: string; url: string; accept: string; authorization: string }[]
  behave(next: Behavior): void; close(): Promise<void>
}

export async function fakeServer(initial: Behavior, port = 0): Promise<FakeServer> {
  let behavior = initial
  const requests: FakeServer['requests'] = []
  const sockets = new Set<import('node:net').Socket>()
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method ?? '', url: req.url ?? '', accept: String(req.headers.accept ?? ''), authorization: String(req.headers.authorization ?? '') })
    const b = behavior
    if (b.kind === 'hang') return // nu răspunde niciodată
    if (b.kind === 'status') { res.writeHead(b.status, { 'content-type': 'application/json' }); res.end(b.body ?? '{"error":"boom"}'); return }
    if (b.kind === 'garbage') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data": [ {"id": "x" '); return }
    if (b.kind === 'huge') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[],"pad":"' + 'a'.repeat(b.bytes) + '"}'); return }
    const body = b.kind === 'models' ? { object: 'list', data: b.data } : b.body
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body))
  })
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve()) })
  const actual = (server.address() as AddressInfo).port
  return {
    port: actual, base: `http://127.0.0.1:${actual}`, requests,
    behave(next) { behavior = next },
    async close() { for (const s of sockets) s.destroy(); await new Promise<void>(r => server.close(() => r())) },
  }
}

export const model = (id: string, label?: string) => ({ id, object: 'model', owned_by: 'playlist', ...(label ? { label } : {}) })

export async function useLocal(app: JourneyApp, provider: LocalProvider, baseUrl: string | null, enabled = true) {
  return writeChange(app, patchProvider(provider, { enabled, ...(baseUrl === null ? {} : { baseUrlOverride: baseUrl }) }))
}

export async function models(app: JourneyApp) {
  const r = await call(app, '/api/codevalanche-desktop/models?fresh=1')
  expect(r.status, 'Lista de modele trebuie să răspundă.').toBe(200)
  return r.data as { models?: any[]; providerCatalogs?: any[] }
}
export async function localModels(app: JourneyApp, provider: LocalProvider) {
  return ((await models(app)).models ?? []).filter(m => m?.providerId === provider)
}
/** Așteaptă până când lista locală are exact id-urile cerute (aplicația revalidează în fundal). */
export async function expectLocalIds(app: JourneyApp, provider: LocalProvider, ids: string[], timeout = 30_000) {
  await expect.poll(async () => (await localModels(app, provider)).map(m => m.id).sort(), { timeout, intervals: [500, 1000, 2000] })
    .toEqual(ids.map(id => `${provider}:${id}`).sort())
}
export async function providerStatus(app: JourneyApp, provider: LocalProvider) {
  const r = await call(app, `/api/codevalanche-desktop/providers/status?providerId=${encodeURIComponent(provider)}`)
  expect(r.status).toBeLessThan(500)
  return (r.data?.providers ?? []).find((p: any) => p.providerId === provider) ?? null
}
export async function catalogRow(app: JourneyApp, provider: LocalProvider) {
  return ((await models(app)).providerCatalogs ?? []).find((p: any) => p.providerId === provider) ?? null
}

/** Serverul nu merge: zero modele pentru furnizor, starea spune asta, iar lista răspunde repede. */
export async function expectDegraded(app: JourneyApp, info: TestInfo, provider: LocalProvider, name: string, maxMs = 12_000) {
  const started = Date.now()
  await expectLocalIds(app, provider, [], 30_000)
  const once = Date.now(); await models(app); const single = Date.now() - once
  const status = await providerStatus(app, provider)
  const catalog = await catalogRow(app, provider)
  await evidence(info, `degradat-${name}`, { single, total: Date.now() - started, status, catalog })
  expect(single, `${name}: lista de modele nu are voie să aștepte serverul stricat.`).toBeLessThan(maxMs)
  if (status) {
    expect(status.modelCount ?? 0).toBe(0)
    expect(status.status === 'ready' && status.degraded !== true, `${name}: furnizorul nu poate apărea „gata” fără modele.`).toBe(false)
  }
}
