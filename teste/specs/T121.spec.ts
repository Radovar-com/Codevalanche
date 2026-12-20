import { test, expect } from '../fixtures/installed'
import { evidence, mission, saveInstructions } from './areas/e'

test('T121 @P2 — Missions salvează instrucțiunile coordonatorului nou', async ({ app }, info) => {
  const workspace = await mission(app, 'T121')
  const text = `Misiunea ${workspace.id}: modifică numai fișierele cerute explicit.\nPăstrează diacriticele: ăâîșț.`
  const result = await saveInstructions(app, workspace, text)
  expect(result.after.instructions.text).toBe(text)
  await evidence(info, 'identitate-misiune-si-instructiuni', { workspaceId: workspace.id, conversationId: workspace.conversationId, ...result })
})
