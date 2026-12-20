import { test, expect } from '../fixtures/installed'
import { api, expectFile, openConversation, project } from '../lib/user-journeys'
import { closeAndReopen, createFile, robustnessPrerequisites, selectedProject } from './areas/h'

import { withSessionRecoveryWitness } from './helpers/session-recovery-witness'

robustnessPrerequisites()

test('T187 @P3 — Trei cicluri Close nu multiplică proiectele sau conversațiile', async ({ app }, info) => {
  test.setTimeout(240_000)
  const workspace = await project(app)
  await withSessionRecoveryWitness(app, workspace, info, async () => {
    await openConversation(app, workspace)
    await createFile(app, workspace, 'h-three-boots.txt', 'T187_DURABLE\n')
    const route = `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/conversations?archived=include`
    const conversations = (await api(app, route)).conversations.map((row: { id: string }) => row.id).sort()
    const projects = (await api(app, '/api/codevalanche/workspaces')).workspaces.map((row: { id: string }) => row.id).sort()
    for (let cycle = 0; cycle < 3; cycle++) {
      await closeAndReopen(app)
      await selectedProject(app, workspace)
      expect((await api(app, route)).conversations.map((row: { id: string }) => row.id).sort()).toEqual(conversations)
      expect((await api(app, '/api/codevalanche/workspaces')).workspaces.map((row: { id: string }) => row.id).sort()).toEqual(projects)
      await expectFile(app, workspace, 'h-three-boots.txt', 'T187_DURABLE\n')
    }
  })
})
