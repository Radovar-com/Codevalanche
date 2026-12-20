import { test, expect } from '../fixtures/installed'
import { evidence, labels, mission, openMemory, saveMemoryFile, memory } from './areas/e'
import { createHash } from 'node:crypto'

test('T123 @P2 — Missions editează un fișier de memorie fără a dubla subiectul', async ({ app }, info) => {
  const workspace = await mission(app, 'T123')
  const dialog = await openMemory(app)
  const initial = await saveMemoryFile(app, workspace, 't123-plan.md', 'PLAYLIST_T123_V1\n')
  await dialog.getByRole('button', { name: 't123-plan.md', exact: true }).click()
  const content = 'PLAYLIST_T123_V2\nDecizie verificată: păstrează API-ul existent.\n'
  await dialog.locator('#projects-memory-file').fill(content)
  await dialog.getByRole('button', { name: labels.save }).click()
  await expect.poll(async () => (await memory(app, workspace, 't123-plan.md')).content).toBe(content)
  const changed = await memory(app, workspace, 't123-plan.md')
  expect(changed.version).not.toBe(initial.version)
  expect(changed.version).toBe(createHash('sha256').update(content).digest('hex'))
  expect((await memory(app, workspace)).topics.filter((row: any) => row.name === 't123-plan.md')).toHaveLength(1)
  await evidence(info, 'memorie-inainte-si-dupa', { workspaceId: workspace.id, initial, changed })
})
