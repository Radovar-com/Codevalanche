import fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { test, expect } from '../fixtures/installed.ts'
import { readCoordinatorMissionRows, startSimulatedMission } from '../lib/mission-journey.ts'
import { assertPlainPath } from '../lib/report-files.mjs'
import { api, history, journey, readRun } from '../lib/user-journeys.ts'

const code = 'T415'
const workerTitle = 'QA T415 reopen worker'
const note = 'QA_T415_NOTE — Păstrează „șirul” exact.\nA doua linie are  două spații.'
const answer = 'MISSION_FIXTURE_OK'

test('T415 @P2 — Un agent terminat se redeschide cu nota exactă', async ({ app }, info) => {
  await journey(info, 'Redeschiderea păstrează sarcina și conversația, trimite nota exactă în rularea nativă nouă și livrează încă un rezultat.', async () => {
    const { workspace, worker, route, overview } = await startSimulatedMission(app, code, workerTitle)
    const workerScope = { ...workspace, conversationId: worker.conversationId }
    await expect.poll(async () => (await overview())?.tasks?.[0]?.state, { timeout: 45_000 })
      .toBe('done_not_verified')
    const initialView = (await overview())!
    expect(initialView.tasks).toHaveLength(1)
    const completed = initialView.tasks![0]!
    expect(completed).toMatchObject({ assignmentId: worker.assignmentId, conversationId: worker.conversationId,
      state: 'done_not_verified', nativeError: null })
    if (completed.taskRevision === null) throw new Error('Lipsește revizia sarcinii care va fi redeschisă.')

    const initialRuns = await history(app, workerScope)
    expect(initialRuns).toHaveLength(1)
    const initialRunId = initialRuns[0]!.runId
    expect((await readRun(app, initialRunId)).state?.status).toBe('finished')

    const rowFor = (runId: string) => 'From ' + workerTitle + ' (' + worker.conversationId + '), run ' + runId + ':\n\n' + answer
    const report = () => readCoordinatorMissionRows(app, workspace)
    await expect.poll(async () => (await report()).map(row => row.body), { timeout: 20_000 })
      .toEqual([rowFor(initialRunId)])

    await api(app, route, 'POST', { action: 'task', taskAction: 'reopen', assignmentId: worker.assignmentId,
      expectedTaskRevision: completed.taskRevision, requestId: randomUUID(), note })

    await expect.poll(async () => (await history(app, workerScope)).length, { timeout: 30_000 }).toBe(2)
    const runs = await history(app, workerScope)
    expect(runs).toHaveLength(2)
    const newRuns = runs.filter(row => row.runId !== initialRunId)
    expect(newRuns).toHaveLength(1)
    const reopenedRunId = newRuns[0]!.runId
    await expect.poll(async () => (await readRun(app, reopenedRunId)).state?.status, { timeout: 45_000 }).toBe('finished')
    const native = await readRun(app, reopenedRunId)
    expect(native.state?.workspace?.id).toBe(workspace.id)
    expect(native.state?.workspace?.conversationId).toBe(worker.conversationId)
    const calls = native.state?.toolCalls.filter(call => call.capabilityId === 'external_agent.run') ?? []
    expect(calls.map(call => call.status)).toEqual(['resolved'])
    expect(calls[0]!.input).toMatchObject({
      displayPrompt: note,
      prompt: 'New message(s) from the project\'s coordinator:\n\nMessage:\n' + note,
    })

    await expect.poll(async () => (await report()).map(row => row.body), { timeout: 20_000 })
      .toEqual([rowFor(initialRunId), rowFor(reopenedRunId)])
    const rows = await report()
    expect(rows).toHaveLength(2)
    expect(new Set(rows.map(row => row.id)).size).toBe(2)
    const finalView = (await overview())!
    expect(finalView.tasks).toHaveLength(1)
    expect(finalView.tasks![0]).toMatchObject({ assignmentId: worker.assignmentId, conversationId: worker.conversationId,
      state: 'done_not_verified', nativeError: null })
    expect(finalView.tasks![0]!.taskRevision).toBeGreaterThan(completed.taskRevision)
    expect(await history(app, workerScope)).toHaveLength(2)

    const file = await assertPlainPath(info.outputPath('mission-reopen.json'))
    await fs.writeFile(file, JSON.stringify({ assignmentId: worker.assignmentId, conversationId: worker.conversationId,
      initialRunId, reopenedRunId, nativeDisplayPrompt: note, coordinatorRows: rows.map(row => row.id) }, null, 2) + '\n', { flag: 'wx' })
    await info.attach('Nota nativă și identitatea agentului redeschis', { path: file, contentType: 'application/json' })
    return 'Nota exactă apare în intrarea noii rulări native. Sarcina și conversația au aceiași identificatori, iar coordonatorul are câte un rezultat pentru fiecare rulare.'
  })
})
