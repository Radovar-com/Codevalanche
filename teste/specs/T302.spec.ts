import { test, expect } from '../fixtures/installed'
import { health, writeTask } from '../lib/user-journeys'

test('T302 @P2 — Pulsul Codex confirmă motorul verificat și o scriere reală', async ({ app }) => {
  expect((await health(app)).codexFound).toBe(true)
  await writeTask(app, 'codex', 'T302', 'bundled-codex.txt')
})
