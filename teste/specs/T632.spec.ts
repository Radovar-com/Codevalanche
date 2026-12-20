import { test, expect } from '../fixtures/installed'
import { putSettings, readSettings } from './areas/z-setari'

test('T632 @P3 @f:setari.document — Salvarea aceluiași document de două ori nu schimbă revizia', async ({ app }) => {
  const before = await readSettings(app)
  const once = await putSettings(app, before.settings, before.revision)
  expect(once.status).toBe(200)
  const mid = await readSettings(app)
  const twice = await putSettings(app, mid.settings, mid.revision)
  expect(twice.status).toBe(200)
  const after = await readSettings(app)
  expect(after.revision).toBe(mid.revision)
  expect(after.settings).toEqual(mid.settings)
})
