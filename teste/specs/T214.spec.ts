import { test, expect } from '../fixtures/installed'
import { randomUUID } from 'node:crypto'
import { newHub, created, iconMap } from './areas/i'

test('T214 @P2 — Color radio are Home End și alegerea persistă la proiect', async ({ app }) => {
  const name = `Playlist T214 ${randomUUID().slice(0, 8)}`
  await newHub(app, name); await app.page.getByTestId('new-hub-icon').click()
  const dialog = app.page.getByTestId('project-icon-dialog')
  const group = dialog.getByRole('radiogroup', { name: /^(Color|Culoare)$/u })
  const first = group.getByRole('radio').first(), last = group.getByRole('radio').last()
  await first.focus(); await first.press('End')
  await expect(last).toBeFocused(); await expect(last).toHaveAttribute('aria-checked', 'true')
  await last.press('Home')
  await expect(first).toBeFocused(); await expect(first).toHaveAttribute('aria-checked', 'true')
  await expect(group.locator('[role="radio"][tabindex="0"]')).toHaveCount(1)
  const rgb = await first.evaluate(element => getComputedStyle(element).backgroundColor)
  await dialog.getByTestId('project-icon-save').click()
  const w = await created(app, name)
  await expect.poll(async () => Boolean((await iconMap(app))[w.id]?.color)).toBe(true)
  const stored = (await iconMap(app))[w.id]
  expect(stored.kind).toBe('icon')
  const storedRgb = await app.page.evaluate(color => { const element = document.createElement('span'); element.style.backgroundColor = color; document.body.append(element); const rgb = getComputedStyle(element).backgroundColor; element.remove(); return rgb }, stored.color)
  expect(storedRgb).toBe(rgb)
  await app.restart(); expect((await iconMap(app))[w.id]).toEqual(stored)
})
