import { readCoordinatorMissionRows, startSimulatedMission } from '../lib/mission-journey.ts'
import fs from 'node:fs/promises'
import { test, expect } from '../fixtures/installed.ts'
import { history, journey, readRun } from '../lib/user-journeys.ts'
import { assertPlainPath } from '../lib/report-files.mjs'
import { readMissionJournal } from '../lib/mission-scenario.mjs'
import { PLAYLIST_TEST_IDS as ids } from '../../components/ui/test-ids.ts'

const code = 'T402'
const workerTitle = 'QA T402 crashing worker'

const restartMarker = '[codevalanche:missions.agentRestarted]'
const failedMarker = '[codevalanche:missions.agentFailed]'

test('T402 @P2 — Două căderi ale aceluiași agent duc la o singură relansare și la eșec', async ({ app }, info) => {
  await journey(info, 'Același agent cade de două ori, este relansat o singură dată și coordonatorul primește rezultatul de eșec.', async () => {
    const { run, workspace, worker, overview } = await startSimulatedMission(app, code, workerTitle)
    const { id } = workspace
    const report = () => readCoordinatorMissionRows(app, workspace)
    const workerScope = { ...workspace, conversationId: worker.conversationId }

    await expect.poll(async () => (await overview())?.tasks?.[0]?.nativeError?.outcome,
      { timeout: 45_000, intervals: [250, 500, 1_000] }).toBe('failed')
    const finalView = (await overview())!
    expect(finalView.tasks).toHaveLength(1)
    expect(finalView.tasks![0]).toMatchObject({ assignmentId: worker.assignmentId,
      conversationId: worker.conversationId, state: 'stopped', nativeWorking: false, nativeError: { outcome: 'failed' } })
    expect(finalView.threads).toHaveLength(1)
    expect(finalView.threads[0]).toMatchObject({ conversationId: worker.conversationId, status: 'failed' })

    const nativeRuns = await history(app, workerScope)
    expect(nativeRuns).toHaveLength(2)
    const runIds = nativeRuns.map(row => row.runId)
    expect(new Set(runIds).size).toBe(2)
    const failedRuns = await Promise.all(runIds.map(runId => readRun(app, runId)))
    for (const result of failedRuns) {
      expect(result.state?.workspace?.id).toBe(id)
      expect(result.state?.workspace?.conversationId).toBe(worker.conversationId)
      expect(result.state?.status).toBe('failed')
      expect(result.events?.filter(event => event.kind === 'run.failed')).toHaveLength(1)
      expect(result.state?.toolCalls.filter(call => call.capabilityId === 'external_agent.run').map(call => call.status))
        .toEqual(['failed'])
    }

    const workerHeading = 'From ' + workerTitle + ' (' + worker.conversationId + '), run '
    const workerRows = async () => (await report()).filter(row => row.body.startsWith(workerHeading))
    const marker = (body: string) => body.split('\n\n')[1]
    await expect.poll(async () => (await workerRows()).map(row => marker(row.body)),
      { timeout: 20_000 }).toEqual([restartMarker, failedMarker])
    const [restartRow, failedRow] = await workerRows()
    const firstRun = runIds.find(runId => restartRow!.body === workerHeading + runId + ':\n\n' + restartMarker)
    const secondRun = runIds.find(runId => failedRow!.body === workerHeading + runId + ':\n\n' + failedMarker)
    expect(firstRun).toBeTruthy()
    expect(secondRun).toBeTruthy()
    expect(secondRun).not.toBe(firstRun)

    const evidence = await readMissionJournal(run, code)
    const turns = evidence.filter(row => row.type === 'turn' && row.mode === 'crash')
    expect(turns).toHaveLength(2)
    expect(new Set(turns.map(row => row.pid)).size).toBe(2)
    expect(new Set(turns.map(row => row.turnId)).size).toBe(2)
    const crashes = []
    for (const turn of turns) {
      const exits = evidence.filter(row => row.pid === turn.pid && row.type === 'exit')
      expect(exits).toHaveLength(1)
      const exit = exits[0]!
      expect(exit.seq).toBe(turn.seq + 1)
      expect(exit.reason).toBe('crash')
      crashes.push({ pid: turn.pid, turnId: turn.turnId, turnAtMs: turn.atMs, exitAtMs: exit.atMs, reason: 'crash' })
    }
    crashes.sort((a, b) => a.turnAtMs - b.turnAtMs)
    expect(crashes[1]!.turnAtMs).toBeGreaterThanOrEqual(crashes[0]!.exitAtMs)

    const failure = app.page.getByTestId(ids.assistantMessage)
      .and(app.page.locator('[data-message-id="' + failedRow!.id + '"]'))
      .getByTestId(ids.assistantBody)
    await expect(failure).toBeVisible({ timeout: 15_000 })
    await expect(failure).toContainText(/\S/u)
    await expect(failure).not.toContainText(failedMarker)
    expect(await history(app, workerScope)).toHaveLength(2)

    const file = await assertPlainPath(info.outputPath('mission-crashes.json'))
    await fs.writeFile(file, JSON.stringify({ worker: { assignmentId: worker.assignmentId, conversationId: worker.conversationId },
      nativeRuns: [{ runId: firstRun, status: 'failed' }, { runId: secondRun, status: 'failed' }],
      crashes, coordinatorRows: [restartRow!.id, failedRow!.id] }, null, 2) + '\n', { flag: 'wx' })
    await info.attach('Două căderi CLI și un singur restart', { path: file, contentType: 'application/json' })
    return 'Două PID-uri au căzut pentru aceeași conversație. Istoricul nativ are două eșecuri, iar coordonatorul afișează un restart și un eșec final.'
  })
})
