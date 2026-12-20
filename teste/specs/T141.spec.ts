import { test } from '../fixtures/installed'
import { previewPrerequisites, startServer, unchangedFiles, expectLive, runMessage, stopServer } from './areas/f'

previewPrerequisites()
test('T141 @P2 — Vite pornește numai prin agent și rămâne canonic după o verificare a proiectului', async ({ app }) => {
  test.setTimeout(360_000)
  const server = await startServer(app, 'codex', 'T141')
  await runMessage(app, server, 'codex', `Read the existing index.html and report its marker ${server.marker}. Do not change any files, stop, restart or replace the running Preview.`)
  await unchangedFiles(app, server)
  await expectLive(app, server)
  await stopServer(app, server)
})
