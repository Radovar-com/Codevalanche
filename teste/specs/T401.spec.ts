import { startSimulatedMission } from '../lib/mission-journey.ts'
import fs from 'node:fs/promises'
import { test, expect } from '../fixtures/installed.ts'
import { api, history, journey } from '../lib/user-journeys.ts'
import { assertPlainPath } from '../lib/report-files.mjs'
import { readMissionJournal } from '../lib/mission-scenario.mjs'

const code = 'T401'
const workerTitle = 'QA T401 silent worker'

test('T401 @P2 — Paznicul trimite impuls, repornește o singură dată și cere ajutor', async ({ app }, info) => {
  test.setTimeout(270_000)
  await journey(info, 'Un agent tăcut primește exact un impuls, este repornit o singură dată și rămâne în așteptare.', async () => {
    const { run, workspace, worker, route, overview } = await startSimulatedMission(app, code, workerTitle)
    const current = (await api(app, route)).state.project.settings
    const settings = await api(app, route, 'POST', { action: 'settings', expectedSettingsRevision: current.revision,
      patch: { nudgeAfterSeconds: 60, restartAfterSeconds: 60, giveUpAfterSeconds: 60 } })
    expect(settings.state.project.settings.revision).toBe(current.revision + 1)
    expect(settings.state.project.settings.nudgeAfterSeconds).toBe(60)

    await expect.poll(async () => (await overview())?.tasks?.find(task => task.title === workerTitle)?.state,
      { timeout: 200_000, intervals: [250, 500, 1_000] }).toBe('waiting_on_you')
    const view = await overview()
    expect(view?.summary?.counts.waiting).toBe(1)
    expect(view?.tasks).toHaveLength(1)
    expect(view?.tasks?.[0]?.assignmentId).toBe(worker.assignmentId)
    expect(view?.tasks?.[0]?.conversationId).toBe(worker.conversationId)
    expect(view?.threads.find(thread => thread.title === workerTitle)?.why).toBe('watchdog')
    const nativeRuns = await history(app, { ...workspace, conversationId: worker.conversationId })
    expect(new Set(nativeRuns.map(row => row.runId)).size).toBe(2)

    const evidence = await readMissionJournal(run, code)
    const turns = evidence.filter(row => row.type === 'turn' && row.mode === 'silent').sort((a, b) => a.atMs - b.atMs)
    const nudges = evidence.filter(row => row.type === 'steer' && row.watchdogNudge)
    expect(turns).toHaveLength(2)
    expect(turns[1]!.pid).not.toBe(turns[0]!.pid)
    expect(nudges).toHaveLength(1)
    expect(nudges[0]!.pid).toBe(turns[0]!.pid)
    expect(nudges[0]!.turnId).toBe(turns[0]!.turnId)
    expect(nudges[0]!.atMs).toBeGreaterThanOrEqual(turns[0]!.atMs)
    expect(nudges[0]!.atMs).toBeLessThanOrEqual(turns[1]!.atMs)
    const file = await assertPlainPath(info.outputPath('mission-watchdog.json'))
    await fs.writeFile(file, JSON.stringify({ workerTitle, finalState: 'waiting_on_you', turns, nudges }, null, 2) + '\n', { flag: 'wx' })
    await info.attach('Dovada impulsului și a restartului CLI simulat', { path: file, contentType: 'application/json' })
    return 'CLI-ul simulat a confirmat impulsul pe prima tură, o singură repornire pe PID distinct și așteptarea în Overview.'
  })
})
