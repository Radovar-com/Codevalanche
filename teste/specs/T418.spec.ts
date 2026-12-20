import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { test, expect } from '../fixtures/installed.ts'
import { startSimulatedMission } from '../lib/mission-journey.ts'
import { missionScenarioDirectory, readMissionJournal } from '../lib/mission-scenario.mjs'
import { assertPlainPath } from '../lib/report-files.mjs'
import { api, history, journey } from '../lib/user-journeys.ts'

const code = 'T418'
const workerTitle = 'QA T418 sleeping worker'
const result = 'QA_T418_RESULT_1'
const frozenMs = 120_000

// Sleep freezes every thread of the app at once. NtSuspendProcess does the
// same for the QA instance only, so the PC itself never sleeps. The mission
// poll sees one gap longer than the engine's suspend threshold.
const freeze = (pid: number, action: 'Suspend' | 'Resume') => {
  const script = `Add-Type -Namespace QA -Name Proc -MemberDefinition '[DllImport("ntdll.dll")] public static extern int Nt${action}Process(System.IntPtr h);'
$p=[Diagnostics.Process]::GetProcessById(${pid})
$s=[QA.Proc]::Nt${action}Process($p.Handle)
if($s -ne 0){throw "Nt${action}Process $s"}`
  const done = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 30_000 })
  if (done.status !== 0) throw new Error(`${action} a eșuat: ${done.stderr || done.error}`)
}

test('T418 @P2 — Sleep-ul aplicației nu este luat drept tăcerea agentului', async ({ app }, info) => {
  test.setTimeout(330_000)
  await journey(info, 'Aplicația este înghețată două minute cât workerul lucrează. La revenire nu vine niciun impuls și nicio repornire, iar workerul termină o singură dată.', async () => {
    const { run, workspace, worker, route, overview } = await startSimulatedMission(app, code, workerTitle)
    const current = (await api(app, route)).state.project.settings
    const settings = await api(app, route, 'POST', { action: 'settings', expectedSettingsRevision: current.revision,
      patch: { nudgeAfterSeconds: 60, restartAfterSeconds: 60, giveUpAfterSeconds: 60 } })
    expect(settings.state.project.settings.nudgeAfterSeconds).toBe(60)

    const turns = async () => (await readMissionJournal(run, code)).filter(row => row.type === 'turn')
    await expect.poll(async () => (await turns()).filter(row => row.mode === 'barrier_worker').length,
      { timeout: 30_000 }).toBe(1)
    const pid = app.pid
    expect(pid).toBeGreaterThan(0)

    const frozenAt = Date.now()
    freeze(pid, 'Suspend')
    try {
      await new Promise(resolve => setTimeout(resolve, frozenMs))
    } finally {
      freeze(pid, 'Resume')
    }
    const resumedAt = Date.now()
    expect(resumedAt - frozenAt).toBeGreaterThanOrEqual(frozenMs)

    // Give the poll several 2 s ticks after the wake. Before the fix, the
    // first tick saw 120 s of silence and nudged the worker at once.
    await new Promise(resolve => setTimeout(resolve, 15_000))
    const afterWake = await readMissionJournal(run, code)
    expect(afterWake.filter(row => row.type === 'steer' && row.watchdogNudge)).toHaveLength(0)
    expect((await overview())?.tasks?.[0]?.state).toBe('working')

    const gate = await assertPlainPath(path.join(missionScenarioDirectory(run, code), 'release-worker-1'))
    await fs.writeFile(gate, '', { flag: 'wx' })
    await expect.poll(async () => (await overview())?.tasks?.[0]?.state, { timeout: 30_000 }).toBe('done_not_verified')

    const evidence = await readMissionJournal(run, code)
    const workerTurns = evidence.filter(row => row.type === 'turn' && row.mode === 'barrier_worker')
    expect(workerTurns).toHaveLength(1)
    expect(evidence.filter(row => row.type === 'steer' && row.watchdogNudge)).toHaveLength(0)
    expect(evidence.filter(row => row.type === 'exit' && row.pid === workerTurns[0]!.pid && row.reason === 'interrupt')).toHaveLength(0)
    const finished = (await overview())!
    expect(finished.tasks).toHaveLength(1)
    expect(finished.tasks![0]).toMatchObject({ assignmentId: worker.assignmentId, conversationId: worker.conversationId,
      state: 'done_not_verified' })
    const runs = await history(app, { ...workspace, conversationId: worker.conversationId })
    expect(new Set(runs.map(row => row.runId)).size).toBe(1)

    const file = await assertPlainPath(info.outputPath('mission-sleep.json'))
    await fs.writeFile(file, JSON.stringify({ workerTitle, frozenAt, resumedAt, frozenMs: resumedAt - frozenAt,
      turns: workerTurns, result }, null, 2) + '\n', { flag: 'wx' })
    await info.attach('Înghețarea aplicației și terminarea fără impuls', { path: file, contentType: 'application/json' })
    return 'După două minute de îngheț, workerul nu a primit impuls și a terminat aceeași tură o singură dată.'
  })
})
