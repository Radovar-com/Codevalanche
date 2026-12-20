import { test } from '../fixtures/installed'
import { previewPrerequisites, startServer, runMessage, expectLive, unchangedFiles, stopServer } from './areas/f'

previewPrerequisites()
test('T143 @P2 — Schimbarea Codex în Claude reutilizează Preview-ul proiectului', async ({ app }) => {
  test.setTimeout(360_000)
  const server = await startServer(app, 'codex', 'T143')
  await runMessage(app, server, 'claude-code', `Inspect the already-running managed project Preview and confirm marker ${server.marker}. Reuse that exact server. Do not restart it, start another, install dependencies or edit files.`)
  await expectLive(app, server)
  await unchangedFiles(app, server)
  await stopServer(app, server)
})
