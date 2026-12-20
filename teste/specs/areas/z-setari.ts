// Zona Z — Setări. Fiecare secțiune, documentul de setări (CAS, validare), normalizarea valorilor greșite.
import { expect, type TestInfo } from '@playwright/test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { enterGuest, ids, type JourneyApp } from '../../lib/user-journeys'
import { readableAlerts } from '../../lib/visible-alerts'
import { call, codeOf, evidence, expectNoRawText, type Reply } from './z-comun'

export const SETTINGS = '/api/codevalanche-desktop/settings'
export const REVISION_HEADER = 'x-codevalanche-settings-revision'

/** Secțiunile vizibile în versiunea publică (Connections e ascunsă cât timp telefonul e oprit). */
export const VISIBLE_SECTIONS = [
  'general', 'profile', 'appearance', 'shortcuts', 'companion', 'providers', 'localAi', 'voice', 'plugins',
  'projects', 'recipes', 'sourceControl', 'activityInbox', 'archive', 'import', 'computerUse', 'browser',
  'power', 'feedback', 'about', 'setupGuide',
] as const
export type Section = (typeof VISIBLE_SECTIONS)[number] | 'connections'

export async function openSettings(app: JourneyApp) {
  await enterGuest(app)
  if (!(await app.page.locator('#codevalanche-settings-tab-general').isVisible())) {
    await app.page.getByTestId(ids.sidebar).getByRole('button', { name: /^(Settings|Setări)$/u }).click()
  }
  await expect(app.page.locator('#codevalanche-settings-tab-general')).toBeVisible({ timeout: 30_000 })
}
export const tab = (app: JourneyApp, section: Section) => app.page.locator(`#codevalanche-settings-tab-${section}`)
export const panel = (app: JourneyApp, section: Section) => app.page.locator(`#codevalanche-settings-panel-${section}`)

export async function openSection(app: JourneyApp, section: Section) {
  await openSettings(app)
  await tab(app, section).scrollIntoViewIfNeeded()
  await tab(app, section).click()
  await expect(tab(app, section)).toHaveAttribute('aria-current', 'page')
  await expect(panel(app, section)).toBeVisible({ timeout: 30_000 })
  await expect(panel(app, section).getByTestId('codevalanche-settings-section-skeleton')).toHaveCount(0, { timeout: 30_000 })
  return panel(app, section)
}

/** Secțiunea se deschide, are conținut, iar alertele vizibile nu conțin coduri brute. */
export async function expectSectionClean(app: JourneyApp, section: Section, phase: string) {
  const scope = await openSection(app, section)
  const text = await expectNoRawText(scope, `Secțiunea ${section} (${phase})`)
  expect(text.trim().length, `Secțiunea ${section} nu poate fi goală (${phase}).`).toBeGreaterThan(20)
  const alerts = readableAlerts(app.page)
  for (let i = 0; i < await alerts.count(); i++) await expectNoRawText(alerts.nth(i), `Alertă în ${section} (${phase})`)
  return text.length
}

export async function chooseTheme(app: JourneyApp, mode: 'light' | 'dark') {
  await openSection(app, 'appearance')
  // Aceleași controale ca în T178 (g.ts): rândul de mod și atributele de pe <html>.
  await app.page.locator('[data-appearance-row="mode"]').locator(`[role="radio"][data-value="${mode}"]`).click()
  await expect(app.page.locator('html')).toHaveAttribute('data-theme-mode', mode)
  await expect(app.page.locator('html')).toHaveAttribute('data-theme-variant', mode)
}

/** Proba completă a unei secțiuni: tema curentă, tema întunecată, apoi după restart. */
export async function sectionJourney(app: JourneyApp, info: TestInfo, section: Section) {
  const light = await expectSectionClean(app, section, 'tema deschisă')
  await chooseTheme(app, 'dark')
  const dark = await expectSectionClean(app, section, 'tema întunecată')
  await app.restart()
  const restarted = await expectSectionClean(app, section, 'după restart')
  await evidence(info, `sectiunea-${section}`, { section, textLength: { light, dark, restarted } })
}

export async function readSettings(app: JourneyApp) {
  const r = await call(app, SETTINGS)
  expect(r.status, 'GET pe setări trebuie să răspundă 200.').toBe(200)
  expect(r.data?.ok, `Setările trebuie citite fără eroare: ${codeOf(r.data)}`).toBe(true)
  expect(typeof r.data.revision, 'Răspunsul trebuie să aibă revizia documentului.').toBe('string')
  return { settings: r.data.settings as Record<string, any>, revision: r.data.revision as string, data: r.data }
}
export async function putSettings(app: JourneyApp, settings: unknown, revision?: string | null, raw = false): Promise<Reply> {
  return call(app, SETTINGS, 'PUT', settings, revision ? { [REVISION_HEADER]: revision } : {}, raw)
}

/** Scrie o modificare și cere confirmarea aplicației. */
export async function writeChange(app: JourneyApp, mutate: (s: Record<string, any>) => Record<string, any>) {
  const before = await readSettings(app)
  const r = await putSettings(app, mutate(structuredClone(before.settings)), before.revision)
  expect(r.status, `Scrierea validă trebuie acceptată: ${codeOf(r.data)}`).toBe(200)
  expect(r.data?.ok).toBe(true)
  return { before, reply: r, after: await readSettings(app) }
}
export const patchBlock = (key: string, patch: Record<string, unknown>) => (s: Record<string, any>) => ({ ...s, [key]: { ...(s[key] ?? {}), ...patch } })
export const patchProvider = (providerId: string, patch: Record<string, unknown>) => (s: Record<string, any>) => ({
  ...s, providers: (s.providers as any[]).map(p => p.providerId === providerId ? { ...p, ...patch } : p),
})

/** Valoarea greșită e refuzată: cod de stare, cod de eroare, document și revizie neschimbate, și după restart. */
export async function expectRefused(app: JourneyApp, info: TestInfo, name: string, mutate: (s: Record<string, any>) => unknown, statuses: number[], error?: RegExp, raw = false) {
  const before = await readSettings(app)
  const r = await putSettings(app, mutate(structuredClone(before.settings)), before.revision, raw)
  await evidence(info, `refuz-${name}`, { status: r.status, error: codeOf(r.data) })
  expect(statuses, `${name}: răspunsul ${r.status} nu este un refuz așteptat.`).toContain(r.status)
  expect(r.data?.ok, `${name}: aplicația nu are voie să confirme valoarea greșită.`).not.toBe(true)
  if (error) expect(codeOf(r.data), `${name}: codul de refuz`).toMatch(error)
  const after = await readSettings(app)
  expect(after.revision, `${name}: revizia nu are voie să se schimbe după refuz.`).toBe(before.revision)
  expect(after.settings).toEqual(before.settings)
  return before
}
export async function expectUnchangedAfterRestart(app: JourneyApp, before: { revision: string; settings: unknown }) {
  await app.restart()
  const after = await readSettings(app)
  expect(after.revision).toBe(before.revision)
  expect(after.settings).toEqual(before.settings)
}

/**
 * O valoare greșită într-un bloc e fie refuzată curat, fie corectată la valoarea documentată.
 * Niciodată salvată așa cum a venit. Rezultatul rămâne și după restart.
 */
export async function expectCorrected(app: JourneyApp, info: TestInfo, key: string, sent: Record<string, unknown>, expected: Record<string, unknown>) {
  const before = await readSettings(app)
  const r = await putSettings(app, patchBlock(key, sent)(structuredClone(before.settings)), before.revision)
  const after = await readSettings(app)
  const outcome = r.status === 200 && r.data?.ok === true ? 'corectat' : 'refuzat'
  await evidence(info, `${key}-${Object.keys(sent).join('-')}`, { sent, expected, outcome, status: r.status, error: codeOf(r.data), saved: after.settings[key] })
  if (outcome === 'refuzat') {
    expect([400, 409], `Refuzul pentru ${key} trebuie să fie 400 sau 409.`).toContain(r.status)
    expect(after.settings[key]).toEqual(before.settings[key])
    return outcome
  }
  expect(after.settings[key], `Valoarea salvată pentru ${key} trebuie să fie cea corectată, nu cea trimisă.`).toMatchObject(expected)
  return outcome
}

export async function expectPersisted(app: JourneyApp, key: string, expected: Record<string, unknown>) {
  await app.restart()
  const after = await readSettings(app)
  expect(after.settings[key], `După restart, ${key} trebuie să păstreze valoarea.`).toMatchObject(expected)
}

/** Fișierul de setări al profilului de test; refuză orice cale din afara profilului. */
export async function settingsFile(app: JourneyApp) {
  const { data } = await readSettings(app)
  const file = typeof data.settingsPath === 'string' ? path.resolve(data.settingsPath) : ''
  const root = path.resolve(app.profileRoot)
  const inside = file && !path.relative(root, file).startsWith('..') && !path.isAbsolute(path.relative(root, file))
  expect(path.basename(root)).toBe('creator-desktop-test')
  return inside ? file : null
}
export async function readFileOrNull(file: string) { try { return await fs.readFile(file, 'utf8') } catch { return null } }

/** Căutare în Setări: scrie textul și întoarce rezultatele afișate. */
export async function searchSettings(app: JourneyApp, query: string) {
  await openSettings(app)
  const field = app.page.getByRole('searchbox', { name: /^(Search settings|Caută în setări)$/u })
    .or(app.page.getByLabel(/^(Search settings|Caută în setări)$/u)).first()
  await field.fill(query)
  await expect(field).toHaveValue(query)
  return field
}
export const noMatch = (app: JourneyApp) => app.page.getByText(/^(No settings match that search\.|Nicio setare nu corespunde acelei căutări\.)$/u)
