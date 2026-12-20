import { test, expect } from '../fixtures/installed'
import { previewPrerequisites, startServer, localServer, expectLive, runMessage, stopServer } from './areas/f'

previewPrerequisites()
test('T156 @P2 — Inventarul local identifică Vite separat de proxy-ul Preview', async ({ app }) => {
  test.setTimeout(360_000)
  const server = await startServer(app, 'claude-code', 'T156')
  const observed = await localServer(app, server)
  for (const port of observed.ports) {
    const response = await app.page.request.get(`http://127.0.0.1:${port}`, { timeout: 5_000 })
    expect(response.ok()).toBe(true)
    expect(await response.text()).toContain(server.marker)
  }
  await runMessage(app, server, 'claude-code', 'Reply LOCAL_SERVER_IDENTITY_T156. Keep the exact existing project server and Preview running unchanged. Do not edit or install.')
  const after = await localServer(app, server)
  expect(after.pid).toBe(observed.pid)
  expect(after.ports).toEqual(observed.ports)
  await expectLive(app, server)
  await stopServer(app, server)
})
