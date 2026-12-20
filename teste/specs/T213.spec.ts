import { test, expect } from '../fixtures/installed'
import { randomUUID } from 'node:crypto'
import { newHub, created, iconMap } from './areas/i'

test('T213 @P2 — Emoji radio schimbă selecția prin săgeată și o salvează durabil', async ({ app }) => {
  const name = `Playlist T213 ${randomUUID().slice(0, 8)}`
  await newHub(app, name)
  await app.page.getByTestId('new-hub-icon').click()
  const dialog = app.page.getByTestId('project-icon-dialog')
  await dialog.getByTestId('project-icon-tab-emoji').click()
  const group = dialog.getByRole('radiogroup', { name: 'Emoji', exact: true })
  const first = group.getByRole('radio').nth(0), next = group.getByRole('radio').nth(1)
  const emoji = await next.getAttribute('aria-label')
  expect(emoji).toBeTruthy()
  await first.focus(); await first.press('ArrowRight')
  await expect(next).toBeFocused(); await expect(next).toHaveAttribute('aria-checked', 'true')
  await expect(group.locator('[role="radio"][tabindex="0"]')).toHaveCount(1)
  await dialog.getByTestId('project-icon-save').click()
  const w = await created(app, name)
  await expect.poll(async () => (await iconMap(app))[w.id]).toEqual({ kind: 'emoji', emoji })
  await app.restart()
  expect((await iconMap(app))[w.id]).toEqual({ kind: 'emoji', emoji })
})
