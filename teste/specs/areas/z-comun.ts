// Zona Z (Claude, 7 nov 2026): ajutoare comune pentru T601+. Doar rute same-origin ale aplicației, fără mock-uri.
import { expect, type Locator, type TestInfo } from '@playwright/test'
import type { JourneyApp } from '../../lib/user-journeys'

export type Reply = { status: number; ok: boolean; data: any; headers: Record<string, string> }

/** fetch prin puntea autentificată a aplicației; acceptă orice metodă, corp brut și antete. */
export async function call(app: JourneyApp, route: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}, raw = false): Promise<Reply> {
  if (!route.startsWith('/api/') || route.startsWith('//')) throw Error('Ruta trebuie să aparțină aplicației.')
  return app.page.evaluate(async ({ route, method, body, headers, raw }) => {
    const init: RequestInit = { method, credentials: 'same-origin', cache: 'no-store', headers: { ...headers } }
    if (body !== undefined) {
      init.body = raw ? String(body) : JSON.stringify(body)
      ;(init.headers as Record<string, string>)['content-type'] = 'application/json'
    }
    const response = await fetch(route, init)
    const text = await response.text()
    let data: unknown = null
    try { data = text ? JSON.parse(text) : null } catch { data = { unparsed: text.slice(0, 2000) } }
    const out: Record<string, string> = {}
    response.headers.forEach((value, key) => { out[key] = value })
    return { status: response.status, ok: response.ok, data, headers: out }
  }, { route, method, body, headers, raw })
}

/** Codul de eroare, oriunde l-ar pune ruta: {error:"x"}, {error:{code:"x"}} sau {code:"x"}. */
export function codeOf(data: any): string {
  const e = data?.error
  return String((e && typeof e === 'object' ? e.code : e) ?? data?.code ?? '')
}

export async function evidence(info: TestInfo, name: string, value: unknown) {
  await info.attach(name, { body: Buffer.from(JSON.stringify(value, null, 2)), contentType: 'application/json' })
}

/** Regula de gust a lui Maintainer: pe ecran nu apar coduri brute, id-uri sau valori JS stricate. */
export const RAW_TEXT = /\b[a-z]+(?:_[a-z0-9]+){2,}\b|\bundefined\b|\bNaN\b|\[object Object\]|\bnull\b|\b(?:cvconn|run|conv|ws)_[A-Za-z0-9]{6,}\b/u

export async function expectNoRawText(scope: Locator, what: string) {
  const text = await scope.innerText()
  const hit = text.match(RAW_TEXT)
  expect(hit?.[0], `${what}: pe ecran a apărut un cod brut sau o valoare stricată.`).toBeUndefined()
  return text
}

export function unique(code: string) { return `${code}-${Math.random().toString(36).slice(2, 10)}` }
