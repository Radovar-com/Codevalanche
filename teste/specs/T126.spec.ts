import { test, expect } from '../fixtures/installed'
import { evidence, mission, saveInstructions, openMemory, memory } from './areas/e'

test('T126 @P2 — Închiderea memoriei abandonează doar instrucțiunile nesalvate', async ({ app }, info) => {
  const workspace = await mission(app, 'T126')
  const saved = `PLAYLIST_T126_SALVAT_${workspace.id}`
  await saveInstructions(app, workspace, saved)
  const before = await memory(app, workspace)
  const dialog = app.page.getByRole('dialog').filter({ has: app.page.locator('#projects-instructions') })
  await dialog.locator('#projects-instructions').fill('PLAYLIST_T126_CIORNA_NESALVATA')
  await dialog.getByRole('button', { name: /^(Close|Închide)$/u }).click()
  await expect(dialog).not.toBeVisible()
  const reopened = await openMemory(app)
  await expect(reopened.locator('#projects-instructions')).toHaveValue(saved)
  expect(await memory(app, workspace)).toEqual(before)
  await evidence(info, 'ciorna-abandonata', { workspaceId: workspace.id, conversationId: workspace.conversationId, before })
})
