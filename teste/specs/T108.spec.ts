import { test, expect } from '../fixtures/installed'
import { createHash } from 'node:crypto'
import { setup, attach, png, report, messages, mainInput, storedBytes } from './areas/d'

test('T108 @P2 — Imaginea se încarcă integral și poate fi eliminată din ciornă', async ({ app }) => {
  expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  expect(png.readUInt32BE(16)).toBe(32)
  expect(png.readUInt32BE(20)).toBe(32)
  expect(png.length, 'Fixture-ul trebuie să depășească pragul imaginilor placeholder de 512 octeți.').toBeGreaterThan(512)
  const expectedSha256 = 'aa4e7199ed41b954e1e09c8f22c09590aacee1207d6230b1f67b7bed3c5d6cbb'
  expect(createHash('sha256').update(png).digest('hex')).toBe(expectedSha256)
  const w = await setup(app, 'T108')
  const upload = await attach(app, w, 'T108-pattern-32.png', 'image/png', png)
  expect(createHash('sha256').update(Buffer.from(await storedBytes(app, w, upload.id))).digest('hex')).toBe(expectedSha256)
  const image = app.page.getByTestId('studio-composer-image-attachment')
  await expect(image).toHaveAttribute('data-attachment-state', 'ready')
  await expect(image.locator('img')).toHaveAttribute('src', /\S/u)
  await image.getByTestId('studio-composer-attachment-remove').click()
  await expect(image).toHaveCount(0)
  await expect(mainInput(app)).toHaveValue('')
  await app.page.reload()
  await expect(app.page.getByTestId('studio-composer-image-attachment')).toHaveCount(0)
  expect(messages(await report(app, w))).toHaveLength(0)
})
