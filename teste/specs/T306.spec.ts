import { test, expect } from '../fixtures/installed'
import { openConversation } from '../lib/user-journeys'
import { expectLive, previewPrerequisites, stopServer } from './areas/f'
import { report, startRegressionServer } from './areas/i'

previewPrerequisites()
test('T306 @P2 — Cleanup-ul Browser nu provoacă panică după restart Preview', async ({ app }) => {
  test.setTimeout(240_000)
  const server = await startRegressionServer(app, 'codex', 'T306')
  await expectLive(app, server)
  await stopServer(app, server)
  await app.restart()
  await openConversation(app, server.workspace)
  expect(app.lifecycleSnapshot().mainRunning).toBe(true)
  const entries = await report(app, server.workspace)
  expect(entries.some(row => row.kind === 'user' && row.body === server.firstPrompt)).toBe(true)
  expect(entries.some(row => row.kind === 'agent' && row.body.endsWith(server.firstReply))).toBe(true)
})
