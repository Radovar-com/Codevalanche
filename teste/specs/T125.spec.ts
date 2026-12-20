import { test, expect } from '../fixtures/installed'
import { evidence, mission, openMemory, saveMemoryFile, memory, raw, missionRoute } from './areas/e'

test('T125 @P2 — Missions refuză o salvare cu versiune veche și păstrează memoria', async ({ app }, info) => {
  const workspace = await mission(app, 'T125')
  await openMemory(app)
  const file = await saveMemoryFile(app, workspace, 't125-decizie.md', 'PLAYLIST_T125_SALVAT\n')
  const refused = await raw(app, missionRoute(workspace), 'POST', {
    action: 'memory_file', conversationId: workspace.conversationId, name: file.name,
    content: 'PLAYLIST_T125_NU_TREBUIE_SALVAT\n', expectedVersion: 'absent',
  })
  expect(refused.ok).toBe(false)
  expect(refused.status).toBe(409)
  expect(refused.data.ok).toBe(false)
  expect(refused.data.error).toBe('projects_command_failed')
  expect(await memory(app, workspace, file.name)).toEqual(file)
  await evidence(info, 'conflict-real-de-memorie', { workspaceId: workspace.id, file, refused })
})
