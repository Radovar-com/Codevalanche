import { test, expect } from '../fixtures/installed'
import { createJob, openJobs, card, listJobs, evidence } from './areas/e'

test('T133 @P2 — Automations separă definițiile și istoricul Alfa de Beta', async ({ app }, info) => {
  const alfa = await createJob(app, 'T133-Alfa', 'codex')
  const beta = await createJob(app, 'T133-Beta', 'claude-code')
  expect(alfa.automation.id).not.toBe(beta.automation.id)
  await openJobs(app, alfa.workspace)
  await expect(card(app, alfa)).toContainText(alfa.automation.name)
  await expect(app.page.getByTestId(`automation-status-${beta.automation.id}`)).toHaveCount(0)
  await openJobs(app, beta.workspace)
  await expect(card(app, beta)).toContainText(beta.automation.name)
  await expect(app.page.getByTestId(`automation-status-${alfa.automation.id}`)).toHaveCount(0)
  expect((await listJobs(app, alfa.workspace)).items.map((row: any) => row.automation.id)).toContain(alfa.automation.id)
  expect((await listJobs(app, beta.workspace)).items.map((row: any) => row.automation.id)).not.toContain(alfa.automation.id)
  await evidence(info, 'definitii-pe-proiecte', { alfa: alfa.automation, beta: beta.automation })
})
