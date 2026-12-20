import { test, expect } from '../fixtures/installed'
import { openConversation } from '../lib/user-journeys'
import { evidence, mission, saveInstructions, saveMemoryFile, restore, openMemory, memory } from './areas/e'

test('T124 @P2 — Missions restaurează instrucțiunile și memoria după restart', async ({ app }, info) => {
  const workspace = await mission(app, 'T124')
  const instructions = `PLAYLIST_T124_${workspace.conversationId}`
  await saveInstructions(app, workspace, instructions)
  const file = await saveMemoryFile(app, workspace, 't124-decizii.md', '# PLAYLIST_T124\nDecizie: verifică rezultatul.\n')
  const before = await memory(app, workspace)
  await restore(app)
  await openConversation(app, workspace)
  const dialog = await openMemory(app)
  await expect(dialog.locator('#projects-instructions')).toHaveValue(instructions)
  await dialog.getByRole('button', { name: 't124-decizii.md', exact: true }).click()
  await expect(dialog.locator('#projects-memory-file')).toHaveValue(file.content)
  expect(await memory(app, workspace)).toEqual(before)
  expect(await memory(app, workspace, file.name)).toEqual(file)
  await evidence(info, 'memorie-restaurata', { workspaceId: workspace.id, conversationId: workspace.conversationId, before, file })
})
