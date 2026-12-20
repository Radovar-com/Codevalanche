import { test, expect } from '../fixtures/installed'
import { seedBaseline } from '../lib/user-journeys'
import { previewPrerequisites, startServer, previewRoute, expectLive, stopServer } from './areas/f'

previewPrerequisites()
test('T155 @P2 — Stop cu autoritatea altui proiect este refuzat fără efect', async ({ app }) => {
  test.setTimeout(240_000)
  const server = await startServer(app, 'codex', 'T155')
  const other = (await seedBaseline(app)).projects.find(row => row.id !== server.workspace.id)!
  const route = `${previewRoute(server.workspace)}?${new URLSearchParams({ expectedWorkspaceId: other.id })}`
  const result = await app.page.evaluate(async route => {
    const response = await fetch(route, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'stop' }) })
    return { status: response.status, body: await response.json() }
  }, route)
  expect(result.status).toBe(409)
  expect(result.body.ok).toBe(false)
  expect(result.body.code).toBe('workspace_authority_mismatch')
  expect(result.body.workspaceId).toBe(server.workspace.id)
  await expectLive(app, server)
  await stopServer(app, server)
})
