import { test, expect } from '../fixtures/installed'
import { freshConversation, openConversation, selectHarness, selectPermission, composerInput, send, finish, commandPrompt, approvalCount, recordedPermission, expectFile, ids } from '../lib/user-journeys'

test('T202 @P2 — Schimbarea Ask în Full în timpul compunerii primei cereri se aplică la Send', async ({ app }) => {
  test.setTimeout(240_000)
  const w = await freshConversation(app, 'codex', 'T202')
  await openConversation(app, w); await selectHarness(app, 'codex'); await selectPermission(app, 'codex', 'ask')
  const prompt = commandPrompt('t202.txt', 'T202_FULL_FIRST_TURN\n')
  await composerInput(app).fill(prompt)
  await selectPermission(app, 'codex', 'full')
  await expect(composerInput(app)).toHaveValue(prompt)
  const result = await finish(app, await send(app, w, prompt), 'codex')
  expect(recordedPermission(result)).toBe(':danger-full-access')
  expect(approvalCount(result)).toBe(0)
  await expect(app.page.getByTestId(ids.approvalCard)).toHaveCount(0)
  await expectFile(app, w, 't202.txt', 'T202_FULL_FIRST_TURN\n')
})
