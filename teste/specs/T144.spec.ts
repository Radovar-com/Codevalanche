import { test, expect } from '../fixtures/installed'
import { api, openConversation } from '../lib/user-journeys'
import { previewPrerequisites, startServer, runMessage, expectLive, stopServer } from './areas/f'

previewPrerequisites()
test('T144 @P2 — O conversație nouă în același proiect folosește același Preview', async ({ app }) => {
  test.setTimeout(360_000)
  const server = await startServer(app, 'codex', 'T144')
  const answer = await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(server.workspace.id)}/conversations`, 'POST', { title: 'Playlist T144 conversația a doua' })
  expect(answer.conversation.workspaceId).toBe(server.workspace.id)
  expect(answer.conversation.id).not.toBe(server.workspace.conversationId)
  const next = { ...server.workspace, conversationId: answer.conversation.id, conversationTitle: answer.conversation.title }
  await openConversation(app, next)
  await runMessage(app, { workspace: next }, 'codex', `Use the existing project Preview to verify ${server.marker}. Leave its current process running unchanged. Do not install, edit or start a different server.`)
  await expectLive(app, server)
  await stopServer(app, server)
})
