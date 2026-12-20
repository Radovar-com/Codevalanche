// Zona Z — Setări apăsate din interfață: fiecare control, efectul lui în documentul de setări și după restart.
// Textele sunt luate din lib/localization/bundles/enSettings.ts și roSettings.ts (aplicația poate fi în engleză sau română).
import { expect, type Locator } from '@playwright/test'
import { type JourneyApp } from '../../lib/user-journeys'
import { expectNoRawText } from './z-comun'
import { openSection, readSettings, type Section } from './z-setari'

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
/** Textul exact, în engleză sau română. */
export const L = (en: string, ro: string) => new RegExp(`^(${esc(en)}|${esc(ro)})$`, 'u')
/** Textul conținut, în engleză sau română. */
export const Lpart = (en: string, ro: string) => new RegExp(`(${esc(en)}|${esc(ro)})`, 'u')

export const sw = (scope: Locator, name: RegExp) => scope.getByRole('switch', { name })
export const btn = (scope: Locator, name: RegExp) => scope.getByRole('button', { name })

/** Așteaptă ca o valoare din documentul de setări să devină cea cerută (salvarea din UI e asincronă). */
export async function waitSetting(app: JourneyApp, read: (s: Record<string, any>) => unknown, expected: unknown, what: string, timeout = 15_000) {
  await expect.poll(async () => read((await readSettings(app)).settings), { timeout, intervals: [200, 400, 800], message: what }).toEqual(expected)
}

/** Repornește aplicația și redeschide secțiunea. */
export async function reopen(app: JourneyApp, section: Section) {
  await app.restart()
  return openSection(app, section)
}

/** Comută un switch din UI și cere ca documentul să urmeze; întoarce valoarea nouă. */
export async function flip(app: JourneyApp, scope: Locator, name: RegExp, read: (s: Record<string, any>) => unknown) {
  const control = sw(scope, name)
  await expect(control).toBeVisible()
  await expect(control).toBeEnabled()
  const before = (await control.getAttribute('aria-checked')) === 'true'
  await control.click()
  await expect(control).toHaveAttribute('aria-checked', String(!before))
  await waitSetting(app, read, !before, `Switch-ul „${name.source}” trebuie salvat în setări.`)
  return !before
}

/** Același switch apăsat de N ori repede: starea finală e cea corectă (paritate), fără eroare pe ecran. */
export async function flipFast(app: JourneyApp, scope: Locator, name: RegExp, read: (s: Record<string, any>) => unknown, times: number) {
  const control = sw(scope, name)
  const before = (await control.getAttribute('aria-checked')) === 'true'
  for (let i = 0; i < times; i++) await control.click({ delay: 0 })
  const expected = times % 2 === 0 ? before : !before
  await expect(control).toHaveAttribute('aria-checked', String(expected), { timeout: 15_000 })
  await waitSetting(app, read, expected, `După ${times} apăsări rapide, valoarea salvată trebuie să fie ${expected}.`)
  await expectNoRawText(scope, 'secțiunea după apăsări rapide')
  return expected
}

export async function checkedState(control: Locator) { return (await control.getAttribute('aria-checked')) === 'true' }

/** Câmp text: scrie, apasă Tab (blur) și întoarce valoarea afișată. */
export async function typeAndBlur(field: Locator, value: string) {
  await field.fill(value)
  await field.press('Tab')
  return field.inputValue()
}

/** Starea „ține PC-ul treaz” citită direct din puntea aplicației (window.codevalancheDesktop.power). */
export async function powerStatus(app: JourneyApp): Promise<any> {
  return app.page.evaluate(async () => {
    const power = (window as any).codevalancheDesktop?.power
    return power ? power.getStatus() : null
  })
}

/** Preferințele Activity Inbox stau în localStorage-ul ferestrei (nu în documentul de setări). */
export const ACTIVITY_KEY = 'codevalanche.studio.activity-inbox.v2'
export async function activityPrefs(app: JourneyApp): Promise<any> {
  return app.page.evaluate(key => { try { return JSON.parse(localStorage.getItem(key) ?? 'null') } catch { return 'stricat' } }, ACTIVITY_KEY)
}
export const ACTIVITY_SWITCHES: { id: string | null; name: RegExp }[] = [
  { id: null, name: L('Open Activity when Codevalanche starts', 'Deschide Activitatea la pornirea Codevalanche') },
  { id: 'repository', name: L('Repository', 'Depozit') },
  { id: 'pull_request', name: L('Pull request', 'Cerere de integrare') },
  { id: 'pinned_messages', name: L('Pinned messages', 'Mesaje fixate') },
  { id: 'codevalanche_outputs', name: L('Codevalanche outputs', 'Rezultate Codevalanche') },
  { id: 'computer_use', name: L('Computer Use', 'Utilizare computer') },
  { id: 'browser', name: L('Browser', 'Navigator') },
  { id: 'background_processes', name: L('Background processes', 'Procese de fundal') },
]

/**
 * Înlocuiește deschiderea în browserul sistemului cu o înregistrare (window.__cvExternal), ca un clic pe un link
 * extern să nu deschidă ferestre pe PC. Întoarce false dacă puntea nu poate fi înlocuită (atunci testul nu apasă).
 */
export async function captureExternal(app: JourneyApp): Promise<boolean> {
  return app.page.evaluate(() => {
    const w = window as any
    w.__cvExternal = []
    const desktop = w.codevalancheDesktop
    if (!desktop) return false
    const record = async (url: string) => { w.__cvExternal.push(String(url)); return { ok: true } }
    try { desktop.openExternal = record } catch { /* obiect înghețat */ }
    if (desktop.openExternal !== record) {
      try { Object.defineProperty(desktop, 'openExternal', { value: record, configurable: true }) } catch { return false }
    }
    w.open = (url: string) => { w.__cvExternal.push(String(url)); return null }
    return desktop.openExternal === record
  })
}
export async function externalOpened(app: JourneyApp): Promise<string[]> { return app.page.evaluate(() => (window as any).__cvExternal ?? []) }

/** Rândul unei scurtături din Settings › Keyboard Shortcuts, după id-ul din lib/ui/keyboard-shortcuts.ts. */
export const shortcutRow = (scope: Locator, id: string) => scope.locator(`[data-shortcut-id="${id}"]`)
export const KEYMAP_KEY = 'codevalanche-keymap-v1'
export async function keymap(app: JourneyApp): Promise<any> {
  return app.page.evaluate(k => { try { return JSON.parse(localStorage.getItem(k) ?? 'null') } catch { return 'stricat' } }, KEYMAP_KEY)
}

export const RECIPES_KEY = 'codevalanche-recipes'
export async function storedRecipes(app: JourneyApp): Promise<any[]> {
  return app.page.evaluate(k => { try { return JSON.parse(localStorage.getItem(k) ?? '{}')?.recipes ?? [] } catch { return [] } }, RECIPES_KEY)
}
export const recipeFile = (recipes: { id: string; name: string; text: string }[]) => Buffer.from(JSON.stringify({ format: 'codevalanche-recipes', version: 2, recipes }))

/** Regula lui Maintainer: niciun cod de eroare brut pe ecran (ex. „Error code: CV-IMPORT-005”). */
export const ERROR_CODE = /Error code|Cod de eroare|\bCV-[A-Z]+-\d+\b/u
