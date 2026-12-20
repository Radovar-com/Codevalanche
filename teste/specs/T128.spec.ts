import { test, expect } from '../fixtures/installed'
import { createJob, editJob, evidence, labels, saveJobForm } from './areas/e'

test('T128 @P2 — Editarea Automations salvează numele, descrierea și noul intent', async ({ app }, info) => {
  const job = await createJob(app, 'T128')
  const board = await editJob(app, job)
  const name = `${job.automation.name} revizuit`, instructions = `${job.automation.instructions}\nOnly this explicit task is authorized.`
  await board.getByLabel(labels.name).fill(name)
  await board.getByLabel(labels.description).fill('PLAYLIST_T128_DESCRIERE_NOUA')
  await board.getByLabel(labels.instructions).fill(instructions)
  const edited = await saveJobForm(app, job)
  expect(edited).toMatchObject({ id: job.automation.id, name, instructions, description: 'PLAYLIST_T128_DESCRIERE_NOUA', modelId: job.automation.modelId, connectionId: job.automation.connectionId, nativePermission: job.automation.nativePermission })
  expect(edited.revision).toBeGreaterThan(job.automation.revision)
  await evidence(info, 'definitie-editata', { before: job.automation, edited })
})
