import fs from 'node:fs/promises'
import path from 'node:path'
import { test, expect } from '../fixtures/installed.ts'
import { readCoordinatorMissionRows, startSimulatedMission } from '../lib/mission-journey.ts'
import { missionScenarioDirectory, readMissionJournal } from '../lib/mission-scenario.mjs'
import { assertPlainPath } from '../lib/report-files.mjs'
import { history, journey, readRun } from '../lib/user-journeys.ts'

const code = 'T407'
const workerTitle = 'QA T407 quota worker'
const finalMarker = 'MISSION_FIXTURE_QUOTA_RESUMED'
const failedMarker = '[codevalanche:missions.agentFailed]'
const restartMarker = '[codevalanche:missions.agentRestarted]'

function codexQuotaError(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || !('content' in payload) || typeof payload.content !== 'string') return false
  try {
    const frame = JSON.parse(payload.content)
    return frame.harnessId === 'codex' && frame.eventType === 'error'
      && frame.raw?.willRetry === false && frame.raw?.error?.codexErrorInfo === 'usageLimitExceeded'
  } catch { return false }
}

test('T407 @P2 — Limita Codex păstrează agentul în așteptare și permite reluarea', async ({ app }, info) => {
  test.setTimeout(240_000)
  await journey(info, 'Workerul Codex lovește limita, așteaptă și livrează rezultatul după eliberare cu aceeași identitate.', async () => {
    const { run, workspace, worker, overview } = await startSimulatedMission(app, code, workerTitle)
    const workerScope = { ...workspace, conversationId: worker.conversationId }
    const identity = { assignmentId: worker.assignmentId, conversationId: worker.conversationId, title: workerTitle }
    const runs = () => history(app, workerScope)

    await expect.poll(async () => {
      for (const { runId } of await runs()) {
        const result = await readRun(app, runId)
        if (result.events?.some(event => event.kind === 'evidence.added'
          && codexQuotaError(event.payload))) return runId
      }
      return null
    }, { timeout: 20_000 }).not.toBeNull()

    await expect.poll(async () => {
      const view = await overview()
      return view?.tasks?.map(task => ({
        assignmentId: task.assignmentId, conversationId: task.conversationId, title: task.title,
        state: task.state, outcome: task.nativeError?.outcome ?? null,
      }))
    }, { timeout: 15_000, message: 'Refuzul usageLimitExceeded trebuie proiectat ca așteptare, nu ca eșec sau restart.' })
      .toEqual([{ ...identity, state: 'waiting_on_you', outcome: null }])
    const pausedRuns = await runs()
    expect(pausedRuns).toHaveLength(1)
    const pausedRun = pausedRuns[0]!.runId
    const paused = await readRun(app, pausedRun)
    expect(paused.state?.workspace).toMatchObject({ id: workspace.id, conversationId: worker.conversationId })
    expect(paused.events?.some(event => event.kind === 'run.failed')).toBe(false)
    const before = (await readMissionJournal(run, code)).filter(event => event.type === 'turn' && event.mode === 'quota_limit')
    expect(before).toHaveLength(1)

    // Release the simulated provider only. The app must resume through its normal lifecycle.
    const marker = await assertPlainPath(path.join(missionScenarioDirectory(run, code), 'quota-released'))
    const releaseAtMs = Date.now()
    await fs.writeFile(marker, 'released\n', { flag: 'wx' })

    // The app re-checks paused runs on its background beat (every 60 s after
    // a 15 s start), so the resume can come up to a minute after the release.
    await expect.poll(async () => (await overview())?.tasks?.[0]?.state,
      { timeout: 120_000, message: 'Agentul trebuie să se reia după dispariția limitei, fără mesaj nou sau restart de watchdog.' })
      .toBe('done_not_verified')
    const finished = (await overview())!
    expect(finished.tasks).toHaveLength(1)
    expect(finished.tasks![0]).toMatchObject({ ...identity, state: 'done_not_verified', nativeError: null })

    const workerRuns = await runs()
    expect(workerRuns.map(row => row.runId)).toContain(pausedRun)
    const states = await Promise.all(workerRuns.map(async ({ runId }) => ({ runId, result: await readRun(app, runId) })))
    const succeeded = states.filter(({ result }) => result.state?.status === 'finished'
      && result.state.toolCalls.some(call => call.capabilityId === 'external_agent.run' && call.status === 'resolved'
        && (call.output as { assistantMessage?: string } | undefined)?.assistantMessage === finalMarker))
    expect(succeeded).toHaveLength(1)
    const resumed = succeeded[0]!
    expect(resumed.result.state?.workspace).toMatchObject({ id: workspace.id, conversationId: worker.conversationId })

    const turns = (await readMissionJournal(run, code)).filter(event => event.type === 'turn' && event.mode === 'quota_limit')
    expect(turns).toHaveLength(2)
    expect(turns.filter(turn => turn.atMs < releaseAtMs)).toHaveLength(1)
    const workerHeading = 'From ' + workerTitle + ' (' + worker.conversationId + '), run '
    const rows = () => readCoordinatorMissionRows(app, workspace)
    await expect.poll(async () => (await rows()).filter(row =>
      row.body === workerHeading + resumed.runId + ':\n\n' + finalMarker).length, { timeout: 20_000 }).toBe(1)
    expect((await rows()).some(row => row.body.startsWith(workerHeading)
      && (row.body.includes(failedMarker) || row.body.includes(restartMarker)))).toBe(false)

    const file = await assertPlainPath(info.outputPath('mission-quota.json'))
    await fs.writeFile(file, JSON.stringify({ ...identity, pausedRun, resumedRun: resumed.runId,
      releaseAtMs, turns, finalMarker }, null, 2) + '\n', { flag: 'wx' })
    await info.attach('Limita Codex și reluarea aceluiași agent', { path: file, contentType: 'application/json' })
    return 'Același agent și aceeași conversație au păstrat așteptarea și au livrat rezultatul după eliberarea cotei.'
  })
})
