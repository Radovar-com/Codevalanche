import { test, expect } from '../fixtures/installed'
import fs from 'node:fs/promises'
import { enterGuest } from '../lib/user-journeys'
import { call, evidence, expectNoRawText } from './areas/z-comun'
import { SETTINGS, patchBlock, putSettings, readFileOrNull, readSettings, settingsFile } from './areas/z-setari'

test('T642 @P2 @f:setari.document @f:ui.fara-coduri-brute — Fișier de setări stricat pe disc: aplicația pornește, spune în cuvinte și salvarea următoare merge', async ({ app }, info) => {
  const file = await settingsFile(app)
  test.skip(!file, 'Calea fișierului de setări nu este în profilul de test; proba nu atinge alt profil.')
  await fs.writeFile(file!, '{ "schemaVersion": "1.0.0", "providers": [ rupt', 'utf8')
  await app.restart()
  await enterGuest(app)
  const read = await call(app, SETTINGS)
  const damaged = { data: read.data, settings: read.data?.settings, revision: read.data?.revision ?? null }
  await evidence(info, 'stare-dupa-stricare', { status: read.status, loadState: read.data?.loadState, error: read.data?.error })
  expect(read.status, 'Citirea setărilor nu are voie să cadă când fișierul e stricat.').toBeLessThan(500)
  expect(damaged.data.loadState).toBe('invalid_file')
  expect(damaged.settings?.schemaVersion, 'Aplicația lucrează pe valorile implicite, nu pe fișierul stricat.').toBe('1.0.0')
  const notice = app.page.getByTestId('codevalanche-damaged-settings-notice')
  if (await notice.count()) await expectNoRawText(notice.first(), 'Anunțul despre fișierul stricat')
  const r = await putSettings(app, patchBlock('power', { keepAwakeDuringActiveTasks: true })(damaged.settings), damaged.revision)
  expect(r.status, 'Un fișier stricat nu are voie să blocheze o salvare (store.rs).').toBe(200)
  const text = await readFileOrNull(file!)
  expect(() => JSON.parse(text!)).not.toThrow()
  await app.restart()
  const after = await readSettings(app)
  expect(after.data.loadState).toBe('file')
  expect(after.settings.power.keepAwakeDuringActiveTasks).toBe(true)
})
