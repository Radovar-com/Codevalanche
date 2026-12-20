import { test, expect } from '../fixtures/installed'
import { createJob, editJob, saveJobForm, evidence, restore, savedJob } from './areas/e'

test('T132 @P2 — Automations salvează politica de reîncercare și pauza după eșecuri', async ({ app }, info) => {
  const job = await createJob(app, 'T132')
  const board = await editJob(app, job)
  const enterNumber = async (label: RegExp, value: string) => {
    const field = board.getByLabel(label)
    await field.click()
    await field.press('ControlOrMeta+A')
    await field.pressSequentially(value)
    await field.press('Tab')
    await expect(field).toHaveValue(value)
  }
  await board.getByRole('combobox', { name: /^(Retry policy|Politica de reîncercare)$/u }).click()
  await app.page.getByRole('option', { name: /^(Exponential backoff|Exponential|Întârziere exponențială|Exponențial)$/u }).click()
  await enterNumber(/^(Attempts \(first run included\)|Încercări \(prima rulare inclusă\))$/u, '4')
  await enterNumber(/^(First delay \(min\)|Prima întârziere \(min\))$/u, '2')
  await enterNumber(/^(Longest delay \(min\)|Cea mai lungă întârziere \(min\))$/u, '8')
  await board.getByRole('checkbox', { name: /^(Also retry runs I cancel|Reîncearcă și rulările pe care le anulez)$/u }).check()
  await board.getByRole('checkbox', { name: /^(Pause after repeated failures|Pauză după eșecuri repetate)$/u }).check()
  await enterNumber(/^(After failures in a row|După eșecuri consecutive)$/u, '3')
  await enterNumber(/^(Pause for \(min\)|Pauză timp de \(min\))$/u, '12')
  await expect(board.getByLabel(/^(Attempts \(first run included\)|Încercări \(prima rulare inclusă\))$/u)).toHaveValue('4')
  await expect(board.getByLabel(/^(First delay \(min\)|Prima întârziere \(min\))$/u)).toHaveValue('2')
  await expect(board.getByLabel(/^(Longest delay \(min\)|Cea mai lungă întârziere \(min\))$/u)).toHaveValue('8')
  const saved = await saveJobForm(app, job)
  expect(saved.retryPolicy).toEqual({ strategy: 'exponential', maxAttempts: 4, baseDelayMs: 120000, maxDelayMs: 480000, retryCanceled: true })
  expect(saved.cooldown).toEqual({ enabled: true, afterConsecutiveFailures: 3, cooldownMs: 720000 })
  await restore(app)
  expect(await savedJob(app, job)).toEqual(saved)
  await evidence(info, 'politici-durabile', saved)
})
