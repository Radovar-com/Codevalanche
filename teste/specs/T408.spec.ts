import fs from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { test, expect } from '../fixtures/installed.ts'
import { readCoordinatorMissionRows, startSimulatedMission } from '../lib/mission-journey.ts'
import { assertPlainPath } from '../lib/report-files.mjs'
import { readMissionJournal } from '../lib/mission-scenario.mjs'
import { history, journey, readRun } from '../lib/user-journeys.ts'
import { resolvePowerShellHost } from '../lib/windows-powershell-hosts.ts'

const code = 'T408'
const workerTitle = 'QA T408 externally stopped worker'
const answer = 'MISSION_FIXTURE_OK'
const restartMarker = '[codevalanche:missions.agentRestarted]'
const execute = promisify(execFile)

function evidenceFrames(result: Awaited<ReturnType<typeof readRun>>, kind: string) {
  return (result.events ?? []).flatMap(event => {
    if (event.kind !== 'evidence.added') return []
    const payload = event.payload as { kind?: unknown; content?: unknown }
    if (payload.kind !== kind || typeof payload.content !== 'string') return []
    try { return [JSON.parse(payload.content)] } catch { return [] }
  })
}

test('T408 @P2 — Oprirea forțată a CLI-ului deținut declanșează o singură relansare', async ({ app }, info) => {
  test.setTimeout(150_000)
  await journey(info, 'Oprirea PID-ului CLI confirmat în jurnal este detectată. Același worker reușește după o singură relansare.', async () => {
    expect(process.platform).toBe('win32')
    const { run, workspace, worker, overview } = await startSimulatedMission(app, code, workerTitle)
    const workerScope = { ...workspace, conversationId: worker.conversationId }
    await expect.poll(async () => (await overview())?.tasks?.[0]?.state, { timeout: 30_000 }).toBe('working')
    const silentTurns = async () => (await readMissionJournal(run, code)).filter(row => row.type === 'turn' && row.mode === 'silent')
    await expect.poll(async () => (await silentTurns()).length, { timeout: 30_000 }).toBe(1)
    const [firstTurn] = await silentTurns()
    expect(firstTurn!.turnId).toBe('mission-fixture-turn-' + firstTurn!.pid + '-1')
    expect(firstTurn!.pid).not.toBe(app.pid)
    expect(firstTurn!.atMs).toBeGreaterThanOrEqual(app.startedAt)

    const startingRuns = await history(app, workerScope)
    expect(startingRuns).toHaveLength(1)
    const firstRunId = startingRuns[0]!.runId
    const starting = await readRun(app, firstRunId)
    expect(starting.state?.workspace).toMatchObject({ id: workspace.id, conversationId: worker.conversationId })
    expect(starting.state?.status).toBe('running')
    const activeCalls = starting.state?.toolCalls.filter(call => call.capabilityId === 'external_agent.run') ?? []
    expect(activeCalls.map(call => call.status)).toEqual(['running'])
    expect(activeCalls[0]!.input).toMatchObject({ displayPrompt: 'QA_T408_HOLD. Wait for the owned process stop.' })
    const started = starting.events?.find(event => event.kind === 'run.started')
    expect(started).toBeDefined()
    expect(firstTurn!.atMs).toBeGreaterThanOrEqual(Date.parse(started!.ts))

    const pulse = await app.pulse()
    expect(pulse).toMatchObject({ testMode: true, pid: app.pid, runId: run.runId, missionScenario: code,
      missionCliIdentity: 'CODEVALANCHE_PLAYLIST_MISSION_CLI_V1' })
    const script = fileURLToPath(new URL('../date/missions-level2/T408-stop-owned.ps1', import.meta.url))
    const host = resolvePowerShellHost(5, process.env, app.profileRoot)
    const { stdout } = await execute(host, ['-NoProfile', '-NonInteractive', '-File', script,
      '-ProfileRoot', app.profileRoot, '-RunId', run.runId, '-AppExe', app.exe, '-DesktopPid', String(app.pid),
      '-DesktopStartedAt', String(app.startedAt), '-WorkerPid', String(firstTurn!.pid),
      '-TurnId', firstTurn!.turnId, '-TurnAt', String(firstTurn!.atMs),
    ], { timeout: 25_000, maxBuffer: 16 * 1024, windowsHide: true })
    const killed = JSON.parse(stdout.trim())
    expect(killed).toMatchObject({ runId: run.runId, scenarioId: code, pid: firstTurn!.pid, desktopPid: app.pid,
      turnId: firstTurn!.turnId, journalAtMs: firstTurn!.atMs, exitCode: 408 })
    expect(killed.relayPid).toBeGreaterThan(0)
    expect(killed.relayPid).not.toBe(killed.pid)
    expect(killed.relayPid).not.toBe(killed.desktopPid)
    expect(killed.workerBirthAtMs).toBeLessThanOrEqual(firstTurn!.atMs)
    expect((await app.pulse()).pid).toBe(killed.desktopPid)

    await expect.poll(async () => (await readRun(app, firstRunId)).state?.status, { timeout: 30_000 }).toBe('failed')
    const failed = await readRun(app, firstRunId)
    expect(failed.events?.filter(event => event.kind === 'run.failed')).toHaveLength(1)
    expect(failed.state?.toolCalls.filter(call => call.capabilityId === 'external_agent.run').map(call => call.status)).toEqual(['failed'])
    const detector = evidenceFrames(failed, 'diagnostic').filter(frame =>
      frame?.format === 'codevalanche.codex_actor_failure.v1' && frame.role === 'primary')
    expect(detector).toHaveLength(1)
    expect(detector[0]).toMatchObject({ phase: 'event', code: expect.stringMatching(/^process_(failed|closed)$/u) })

    await expect.poll(async () => (await history(app, workerScope)).length, { timeout: 30_000 }).toBe(2)
    const attempts = await history(app, workerScope)
    expect(attempts).toHaveLength(2)
    const replacement = attempts.filter(row => row.runId !== firstRunId)
    expect(replacement).toHaveLength(1)
    const recoveredRunId = replacement[0]!.runId
    await expect.poll(async () => (await readRun(app, recoveredRunId)).state?.status, { timeout: 30_000 }).toBe('finished')
    const recovered = await readRun(app, recoveredRunId)
    expect(recovered.state?.workspace).toMatchObject({ id: workspace.id, conversationId: worker.conversationId })
    const calls = recovered.state?.toolCalls.filter(call => call.capabilityId === 'external_agent.run') ?? []
    expect(calls.map(call => call.status)).toEqual(['resolved'])
    expect(calls[0]!.output).toMatchObject({ assistantMessage: answer })
    const completions = evidenceFrames(recovered, 'stream_json').filter(frame =>
      frame?.schema === 'codevalanche.harness_semantic_event.v1' && frame.raw?.type === 'turn/completed'
        && frame.raw.turn?.status === 'completed')
    expect(completions).toHaveLength(1)
    const recoveredTurnId = completions[0]!.raw.turn.id
    expect(recoveredTurnId).not.toBe(firstTurn!.turnId)

    const heading = 'From ' + workerTitle + ' (' + worker.conversationId + '), run '
    const expectedRows = [heading + firstRunId + ':\n\n' + restartMarker, heading + recoveredRunId + ':\n\n' + answer]
    const report = () => readCoordinatorMissionRows(app, workspace)
    await expect.poll(async () => (await report()).map(row => row.body), { timeout: 20_000 }).toEqual(expectedRows)
    await expect.poll(async () => (await overview())?.tasks?.[0]?.state, { timeout: 20_000 }).toBe('done_not_verified')
    const finalView = (await overview())!
    expect(finalView.tasks).toHaveLength(1)
    expect(finalView.tasks![0]).toMatchObject({ assignmentId: worker.assignmentId, conversationId: worker.conversationId,
      state: 'done_not_verified', nativeWorking: false, nativeError: null })

    const journal = await readMissionJournal(run, code)
    const recoveredTurns = journal.filter(row => row.type === 'turn' && row.turnId === recoveredTurnId)
    expect(recoveredTurns).toHaveLength(1)
    expect(recoveredTurns[0]).toMatchObject({ mode: 'normal' })
    expect(recoveredTurns[0]!.pid).not.toBe(firstTurn!.pid)
    expect(journal.filter(row => row.pid === firstTurn!.pid).map(row => row.type)).toEqual(['turn'])
    expect(journal.filter(row => row.type === 'steer' && row.watchdogNudge)).toEqual([])
    expect((await history(app, workerScope)).map(row => row.runId).sort()).toEqual([firstRunId, recoveredRunId].sort())
    const rows = await report()
    expect(rows.map(row => row.body)).toEqual(expectedRows)

    const file = await assertPlainPath(info.outputPath('mission-owned-cli-exit.json'))
    await fs.writeFile(file, JSON.stringify({ killed, detector: detector[0], assignmentId: worker.assignmentId,
      conversationId: worker.conversationId, firstRunId, recoveredRunId, recoveredTurn: recoveredTurns[0],
      coordinatorRowIds: rows.map(row => row.id) }, null, 2) + '\n', { flag: 'wx' })
    await info.attach('PID-ul terminat, detectorul și unica relansare', { path: file, contentType: 'application/json' })
    return 'Handle-ul PID-ului din jurnal confirmă ieșirea forțată. Detectorul nativ a înregistrat căderea, iar același worker a terminat după o singură relansare.'
  })
})
