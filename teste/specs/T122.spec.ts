import { test, expect } from '../fixtures/installed'
import { evidence, mission, openMemory, saveMemoryFile, memory } from './areas/e'

test('T122 @P2 — Missions scrie indexul MEMORY.md cu octeți și versiune exacte', async ({ app }, info) => {
  const workspace = await mission(app, 'T122')
  await openMemory(app)
  const content = `# Misiunea ${workspace.id}\n\n- Obiectiv: PLAYLIST_T122\n`
  const file = await saveMemoryFile(app, workspace, 'MEMORY.md', content)
  expect((await memory(app, workspace)).index.name).toBe('MEMORY.md')
  await evidence(info, 'index-misiune-salvat', { workspaceId: workspace.id, conversationId: workspace.conversationId, file })
})
